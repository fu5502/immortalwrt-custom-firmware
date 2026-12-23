#!/usr/bin/env bash
set -euo pipefail

RELEASE="${RELEASE:-latest}"
TARGET_PATH="${TARGET_PATH:-x86/64}"
PROFILE="${PROFILE:-generic}"
ROOTFS_PARTSIZE="${ROOTFS_PARTSIZE:-2048}"
IMAGEBUILDER_URL="${IMAGEBUILDER_URL:-}"
HOMEPAGE_API_REPO="${HOMEPAGE_API_REPO:-fu5502/luci-app-homepage-api}"
CF_OPTIMIZE_REPO="${CF_OPTIMIZE_REPO:-fu5502/luci-app-cf-optimize}"
OPENBOX_REPO="${OPENBOX_REPO:-liandu2024/Open-Box}"
# MaoFan is unpacked into the image (not installed through apk), so its release
# is pinned to the version verified on the router. Set MAOFAN_VERSION=latest to
# follow the newest upstream release instead.
MAOFAN_REPO="${MAOFAN_REPO:-huladabang/luci-theme-maofan}"
MAOFAN_VERSION="${MAOFAN_VERSION:-1.3.2}"
DOWNLOAD_BASE="${DOWNLOAD_BASE:-https://downloads.immortalwrt.org/releases}"
BUILD_UPSTREAM_PACKAGES="${BUILD_UPSTREAM_PACKAGES:-${BUILD_UPSTREAM_PROXY_PACKAGES:-1}}"
UPSTREAM_APK_REPOSITORIES_FILE="${UPSTREAM_APK_REPOSITORIES_FILE:-config/upstream-apk-repositories.txt}"
UPSTREAM_RELEASE_APKS_FILE="${UPSTREAM_RELEASE_APKS_FILE:-config/upstream-release-apks.txt}"
UPSTREAM_SDK_PACKAGES_FILE="${UPSTREAM_SDK_PACKAGES_FILE:-config/upstream-sdk-packages.txt}"

workspace="${GITHUB_WORKSPACE:-$(pwd)}"
run_root="${RUNNER_TEMP:-/tmp}/immortalwrt-custom-firmware"
workdir="${run_root}/imagebuilder"
sdkdir="${run_root}/sdk"
artifacts="${workspace}/artifacts"
target_dash="${TARGET_PATH//\//-}"
requested_release="${RELEASE}"
upstream_summary="${run_root}/UPSTREAM-PACKAGES.txt"
firmware_contents_summary="${run_root}/FIRMWARE-CONTENTS.txt"
upstream_extra_packages=""

resolve_python() {
  local candidate

  if [ -n "${PYTHON:-}" ]; then
    if "${PYTHON}" -c 'import json' >/dev/null 2>&1; then
      printf '%s\n' "${PYTHON}"
      return
    fi
    echo "Configured PYTHON is not usable: ${PYTHON}" >&2
    exit 1
  fi

  for candidate in python3 python; do
    if command -v "${candidate}" >/dev/null 2>&1 && "${candidate}" -c 'import json' >/dev/null 2>&1; then
      printf '%s\n' "${candidate}"
      return
    fi
  done

  echo "Could not find a usable Python interpreter" >&2
  exit 1
}

PYTHON_BIN="$(resolve_python)"

github_api_curl() {
  # Authenticate GitHub API calls with the workflow token when available;
  # anonymous calls share a 60/hour per-IP rate limit across runners and
  # intermittently fail with 403 (build #186).
  if [ -n "${GH_TOKEN:-}" ]; then
    curl -fsSL -H "Authorization: Bearer ${GH_TOKEN}" -H "Accept: application/vnd.github+json" "$@"
  else
    curl -fsSL "$@"
  fi
}

resolve_latest_release() {
  local release_index latest_release

  release_index="$(curl -fsSL --retry 3 "${DOWNLOAD_BASE}/")"
  latest_release="$(
    printf '%s\n' "${release_index}" |
      grep -Eo 'href="[0-9]+(\.[0-9]+){1,2}/"' |
      sed -E 's|href="([^"]+)/"|\1|' |
      sort -V |
      tail -n 1
  )"

  if [ -z "${latest_release}" ]; then
    echo "Could not resolve latest ImmortalWrt release from ${DOWNLOAD_BASE}/" >&2
    exit 1
  fi

  printf '%s\n' "${latest_release}"
}

resolve_sdk_url() {
  local target_index sdk_name

  target_index="$(curl -fsSL --retry 3 "${DOWNLOAD_BASE}/${RELEASE}/targets/${TARGET_PATH}/")"
  sdk_name="$(
    printf '%s\n' "${target_index}" |
      grep -Eo "immortalwrt-sdk-${RELEASE}-${target_dash}[^\"<]*\\.tar\\.zst" |
      sort -V |
      tail -n 1
  )"

  if [ -z "${sdk_name}" ]; then
    echo "Could not resolve ImmortalWrt SDK for ${RELEASE} ${TARGET_PATH}" >&2
    exit 1
  fi

  printf '%s/%s/targets/%s/%s\n' "${DOWNLOAD_BASE}" "${RELEASE}" "${TARGET_PATH}" "${sdk_name}"
}

if [ "${RELEASE}" = "latest" ]; then
  RELEASE="$(resolve_latest_release)"
  echo "Resolved latest ImmortalWrt release: ${RELEASE}"
fi

if [ -z "${IMAGEBUILDER_URL}" ]; then
  IMAGEBUILDER_URL="${DOWNLOAD_BASE}/${RELEASE}/targets/${TARGET_PATH}/immortalwrt-imagebuilder-${RELEASE}-${target_dash}.Linux-x86_64.tar.zst"
fi

SDK_URL="${SDK_URL:-$(resolve_sdk_url)}"

if [ -n "${GITHUB_ENV:-}" ]; then
  {
    echo "REQUESTED_RELEASE=${requested_release}"
    echo "RESOLVED_RELEASE=${RELEASE}"
    echo "IMAGEBUILDER_URL=${IMAGEBUILDER_URL}"
    echo "SDK_URL=${SDK_URL}"
  } >> "${GITHUB_ENV}"
fi

rm -rf "${run_root}" "${artifacts}"
mkdir -p "${workdir}" "${artifacts}"
mkdir -p "$(dirname "${upstream_summary}")"
: > "${upstream_summary}"

echo "Downloading ImageBuilder:"
echo "${IMAGEBUILDER_URL}"
curl -fL --retry 3 -o "${workdir}/imagebuilder.tar.zst" "${IMAGEBUILDER_URL}"
tar --zstd -xf "${workdir}/imagebuilder.tar.zst" -C "${workdir}" --strip-components=1

custom_files="${workdir}/custom-files"
mkdir -p "${custom_files}"
upstream_package_dir="${workdir}/packages"
mkdir -p "${upstream_package_dir}"

trim() {
  local value="$1"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s' "${value}"
}

add_unique_word() {
  local word="$1"
  local current="$2"

  case " ${current} " in
    *" ${word} "*) printf '%s' "${current}" ;;
    *) printf '%s' "$(trim "${current} ${word}")" ;;
  esac
}

configure_upstream_apk_repositories() {
  local config_file="${workspace}/${UPSTREAM_APK_REPOSITORIES_FILE}"
  local repositories_file="${workdir}/repositories"
  local line name key_url repository_urls package_names repository_url key_path

  if [ ! -s "${config_file}" ]; then
    echo "No upstream apk repository config found at ${config_file}; skipping"
    return
  fi

  if [ ! -f "${repositories_file}" ]; then
    echo "ImageBuilder apk repositories file not found: ${repositories_file}" >&2
    exit 1
  fi

  mkdir -p "${workdir}/keys"

  while IFS= read -r line || [ -n "${line}" ]; do
    line="${line%%#*}"
    line="$(trim "${line}")"
    [ -z "${line}" ] && continue

    IFS='|' read -r name key_url repository_urls package_names _ <<< "${line}"
    name="$(trim "${name}")"
    key_url="$(trim "${key_url}")"
    repository_urls="$(trim "${repository_urls}")"
    package_names="$(trim "${package_names}")"

    if [ -z "${name}" ] || [ -z "${key_url}" ] || [ -z "${repository_urls}" ] || [ -z "${package_names}" ]; then
      echo "Invalid upstream apk repository entry: ${line}" >&2
      exit 1
    fi

    echo "Adding upstream apk repository group: ${name}"
    key_path="${workdir}/keys/${name}.pem"
    local_key="${workspace}/config/keys/${name}.pem"
    if [ -f "${local_key}" ]; then
      echo "Using bundled signing key for ${name}: config/keys/${name}.pem"
      cp "${local_key}" "${key_path}"
    else
      curl -fL --retry 3 -o "${key_path}" "${key_url}"
    fi

    for repository_url in ${repository_urls}; do
      if ! grep -qxF "${repository_url}" "${repositories_file}"; then
        echo "${repository_url}" >> "${repositories_file}"
      fi
    done

    for package_name in ${package_names}; do
      upstream_extra_packages="$(add_unique_word "${package_name}" "${upstream_extra_packages}")"
    done

    printf 'apk-repo|%s|%s|%s|%s\n' "${name}" "${key_url}" "${repository_urls}" "${package_names}" >> "${upstream_summary}"
  done < "${config_file}"
}

download_upstream_release_apks() {
  local config_file="${workspace}/${UPSTREAM_RELEASE_APKS_FILE}"
  local line name repo asset_regex api_url release_json tag asset_info asset_url asset_name

  if [ ! -s "${config_file}" ]; then
    echo "No upstream release apk config found at ${config_file}; skipping"
    return
  fi

  while IFS= read -r line || [ -n "${line}" ]; do
    line="${line%%#*}"
    line="$(trim "${line}")"
    [ -z "${line}" ] && continue

    IFS='|' read -r name repo asset_regex _ <<< "${line}"
    name="$(trim "${name}")"
    repo="$(trim "${repo}")"
    asset_regex="$(trim "${asset_regex}")"

    if [ -z "${name}" ] || [ -z "${repo}" ] || [ -z "${asset_regex}" ]; then
      echo "Invalid upstream release apk entry: ${line}" >&2
      exit 1
    fi

    case "${repo}" in
      http://*|https://*)
        asset_url="${repo}"
        asset_name="$(basename "${asset_url}")"
        echo "Downloading direct upstream package ${name}: ${asset_name}"
        curl -fL --retry 3 -o "${upstream_package_dir}/${asset_name}" "${asset_url}"
        printf 'direct-apk|%s|%s|latest|%s\n' "${name}" "${asset_url}" "${asset_name}" >> "${upstream_summary}"
        continue
        ;;
    esac

    api_url="https://api.github.com/repos/${repo}/releases/latest"
    release_json="$(github_api_curl --retry 3 "${api_url}")"
    tag="$(
      printf '%s\n' "${release_json}" |
        "${PYTHON_BIN}" -c 'import json,sys; print(json.load(sys.stdin).get("tag_name", "unknown"))'
    )"
    asset_info="$(
      printf '%s\n' "${release_json}" |
        "${PYTHON_BIN}" -c 'import json,re,sys; data=json.load(sys.stdin); pat=re.compile(sys.argv[1]); matches=[a for a in data.get("assets", []) if pat.search(a.get("name", ""))]; print(matches[0]["browser_download_url"] + "|" + matches[0]["name"] if matches else "")' "${asset_regex}"
    )"

    if [ -z "${asset_info}" ]; then
      echo "Could not find latest ${name} asset matching ${asset_regex} in ${repo}" >&2
      exit 1
    fi

    asset_url="${asset_info%%|*}"
    asset_name="${asset_info#*|}"
    echo "Downloading latest ${name} package: ${asset_name}"
    curl -fL --retry 3 -o "${upstream_package_dir}/${asset_name}" "${asset_url}"
    printf 'release-apk|%s|https://github.com/%s|%s|%s\n' "${name}" "${repo}" "${tag}" "${asset_name}" >> "${upstream_summary}"
  done < "${config_file}"
}

build_upstream_sdk_packages() {
  local config_file="${workspace}/${UPSTREAM_SDK_PACKAGES_FILE}"
  local line name feed repo branch make_target artifact_globs kconfig_snippet
  local feed_names="base packages routing luci"
  local sdk_packages_dir built_count feed_commit artifact_glob snippet_path
  local -a sdk_entries=()

  if [ ! -s "${config_file}" ]; then
    echo "No upstream SDK package config found at ${config_file}; skipping"
    return
  fi

  echo "Downloading ImmortalWrt SDK:"
  echo "${SDK_URL}"
  mkdir -p "${sdkdir}"
  curl -fL --retry 3 -o "${sdkdir}/sdk.tar.zst" "${SDK_URL}"
  tar --zstd -xf "${sdkdir}/sdk.tar.zst" -C "${sdkdir}" --strip-components=1

  while IFS= read -r line || [ -n "${line}" ]; do
    line="${line%%#*}"
    line="$(trim "${line}")"
    [ -z "${line}" ] && continue

    IFS='|' read -r name feed repo branch make_target artifact_globs kconfig_snippet _ <<< "${line}"
    name="$(trim "${name}")"
    feed="$(trim "${feed}")"
    repo="$(trim "${repo}")"
    branch="$(trim "${branch}")"
    make_target="$(trim "${make_target}")"
    artifact_globs="$(trim "${artifact_globs}")"
    kconfig_snippet="$(trim "${kconfig_snippet:-}")"

    if [ -z "${name}" ] || [ -z "${feed}" ] || [ -z "${repo}" ] || [ -z "${branch}" ] || [ -z "${make_target}" ] || [ -z "${artifact_globs}" ]; then
      echo "Invalid upstream SDK package entry: ${line}" >&2
      exit 1
    fi

    # Prepend custom feed to feeds.conf.default to give it highest priority over default feeds
    sed -i "1i src-git ${feed} ${repo};${branch}" "${sdkdir}/feeds.conf.default"
    feed_names="$(add_unique_word "${feed}" "${feed_names}")"
    sdk_entries+=("${name}|${feed}|${repo}|${branch}|${make_target}|${artifact_globs}|${kconfig_snippet:-}")
  done < "${config_file}"

  make -C "${sdkdir}" defconfig
  "${sdkdir}/scripts/feeds" update ${feed_names}

  for feed in ${feed_names}; do
    "${sdkdir}/scripts/feeds" install -f -p "${feed}" -a
  done

  # Explicitly reinstall configured packages from their designated feeds to guarantee override
  for line in "${sdk_entries[@]}"; do
    IFS='|' read -r name feed repo branch make_target artifact_globs kconfig_snippet <<< "${line}"
    "${sdkdir}/scripts/feeds" install -f -p "${feed}" "${name}" 2>/dev/null || true
  done

  for line in "${sdk_entries[@]}"; do
    IFS='|' read -r name feed repo branch make_target artifact_globs kconfig_snippet <<< "${line}"
    if [ -n "${kconfig_snippet}" ] && [ "${kconfig_snippet}" != "-" ]; then
      snippet_path="${workspace}/${kconfig_snippet}"
      if [ ! -f "${snippet_path}" ]; then
        echo "Kconfig snippet for ${name} not found: ${snippet_path}" >&2
        exit 1
      fi
      cat "${snippet_path}" >> "${sdkdir}/.config"
    fi
  done

  make -C "${sdkdir}" defconfig
  sdk_packages_dir="${sdkdir}/bin/packages"

  for line in "${sdk_entries[@]}"; do
    IFS='|' read -r name feed repo branch make_target artifact_globs kconfig_snippet <<< "${line}"
    echo "Building latest ${name} from ${repo};${branch}"
    make -C "${sdkdir}" "${make_target}" -j"$(nproc)" V=s

    feed_commit="$(git -C "${sdkdir}/feeds/${feed}" rev-parse HEAD)"
    built_count=0
    for artifact_glob in ${artifact_globs}; do
      while IFS= read -r artifact; do
        cp -v "${artifact}" "${upstream_package_dir}/"
        built_count=$((built_count + 1))
      done < <(find "${sdk_packages_dir}" -type f -name "${artifact_glob}" | sort)
    done

    if [ "${built_count}" -eq 0 ]; then
      echo "${name} build finished but no artifact matched: ${artifact_globs}" >&2
      exit 1
    fi

    printf 'sdk-feed|%s|%s|%s|%s|%s artifacts\n' "${name}" "${repo}" "${branch}" "${feed_commit}" "${built_count}" >> "${upstream_summary}"
  done
}

verify_firmware_contents() {
  local installed_db rootfs_dir package version file
  local distfeeds_file firstboot_file firmware_project_file
  local -a required_packages=(
    luci-app-store
    taskd
    luci-lib-taskd
    luci-theme-bootstrap
  )
  # Argon is replaced by MaoFan and the QuickStart front end is replaced by the
  # MaoFan dashboard. Fail the build if any of them finds its way back into the
  # image (for example as a new dependency of another package).
  local -a forbidden_packages=(
    luci-theme-argon
    luci-app-argon-config
    luci-i18n-argon-config-zh-cn
    luci-app-quickstart
    luci-i18n-quickstart-zh-cn
    quickstart
  )
  local -a maofan_required_files=(
    etc/config/maofan
    etc/init.d/maofan-collector
    etc/maofan/installed-files.list
    usr/libexec/maofan-stun
    usr/libexec/maofan-run
    usr/libexec/maofan-upgrade.sh
    usr/libexec/rpcd/maofan
    usr/share/luci/menu.d/zzz-luci-app-maofan.json
    usr/share/rpcd/acl.d/luci-app-maofan.json
    usr/share/maofan/collector.uc
    usr/share/maofan/stun.uc
    usr/share/ucode/luci/template/themes/maofan/header.ut
    usr/share/ucode/luci/template/themes/maofan/footer.ut
    www/luci-static/maofan/cascade.css
    www/luci-static/maofan/bootstrap.css
    www/luci-static/maofan/login.css
    www/luci-static/maofan/theme.js
    www/luci-static/resources/menu-maofan.js
    www/luci-static/resources/maofan/core.js
    www/luci-static/resources/maofan/dashboard.js
    www/luci-static/resources/view/maofan/overview.js
  )
  local -a maofan_executables=(
    etc/init.d/maofan-collector
    usr/libexec/maofan-stun
    usr/libexec/maofan-run
    usr/libexec/maofan-upgrade.sh
    usr/libexec/rpcd/maofan
  )
  local -a required_files=(
    etc/init.d/istore
    usr/bin/update-passwall
    usr/bin/update-firmware
    www/luci-static/resources/view/system/firmware_upgrade.js
    www/luci-static/resources/view/status/include/15_firmware_project.js
    usr/lib/lua/luci/controller/store.lua
    usr/share/rpcd/ucode/luci
    www/luci-static/resources/view/status/include/10_system.js
    etc/config/cf_optimize
    usr/share/rpcd/ucode/cf_optimize
    usr/share/cf_optimize/render_status.uc
    usr/share/luci/menu.d/luci-app-cf_optimize.json
    usr/share/rpcd/acl.d/luci-app-cf_optimize.json
    www/luci-static/resources/view/services/cf_optimize.js
    root/cf_optimize/cf-autoupdate.sh
    opt/open-box/meta.json
    etc/init.d/openbox-panel
    usr/share/luci/menu.d/luci-app-openbox.json
    www/luci-static/bootstrap/cascade.css
    "${maofan_required_files[@]}"
  )

  installed_db="$(
    find "${workdir}/build_dir" -type f \
      -path '*/lib/apk/db/installed' \
      ! -path '*/root.orig*/*' \
      -print \
      -quit
  )"

  if [ -z "${installed_db}" ]; then
    echo "Could not find the firmware APK installed database" >&2
    exit 1
  fi

  rootfs_dir="${installed_db%/lib/apk/db/installed}"
  distfeeds_file="${rootfs_dir}/etc/apk/repositories.d/distfeeds.list"
  firstboot_file="${rootfs_dir}/etc/uci-defaults/99-fu550-custom-firmware"
  firmware_project_file="${rootfs_dir}/www/luci-static/resources/view/status/include/15_firmware_project.js"
  : > "${firmware_contents_summary}"

  if [ ! -f "${distfeeds_file}" ]; then
    echo "Firmware distfeeds file is missing: ${distfeeds_file}" >&2
    exit 1
  fi
  if grep -Eq 'downloads\.openwrt\.org|mirrors\.vsean\.net/openwrt' "${distfeeds_file}"; then
    echo "Firmware distfeeds contains an incompatible OpenWrt repository:" >&2
    cat "${distfeeds_file}" >&2
    exit 1
  fi
  if ! grep -qF "${DOWNLOAD_BASE}/${RELEASE}/" "${distfeeds_file}"; then
    echo "Firmware distfeeds does not contain the expected ImmortalWrt release repository:" >&2
    cat "${distfeeds_file}" >&2
    exit 1
  fi
  printf 'repository|distfeeds|%s/%s/\n' "${DOWNLOAD_BASE}" "${RELEASE}" |
    tee -a "${firmware_contents_summary}"

  if [ ! -f "${firstboot_file}" ] ||
    ! grep -qF "apk_mirror='https://downloads.immortalwrt.org'" "${firstboot_file}"; then
    echo "Firmware first-boot source repair is missing or invalid: ${firstboot_file}" >&2
    exit 1
  fi
  printf 'firstboot|apk-mirror|https://downloads.immortalwrt.org\n' |
    tee -a "${firmware_contents_summary}"

  if [ ! -f "${firmware_project_file}" ] ||
    ! grep -qF 'https://github.com/fu5502/immortalwrt-custom-firmware' "${firmware_project_file}"; then
    echo "Firmware project status link is missing or invalid: ${firmware_project_file}" >&2
    exit 1
  fi
  printf 'status-link|firmware-project|https://github.com/fu5502/immortalwrt-custom-firmware\n' |
    tee -a "${firmware_contents_summary}"

  local ucode_luci_file="${rootfs_dir}/usr/share/rpcd/ucode/luci"
  if [ ! -f "${ucode_luci_file}" ] || ! grep -qF 'getCPUUsage:' "${ucode_luci_file}"; then
    echo "Firmware ucode luci is missing getCPUUsage fix: ${ucode_luci_file}" >&2
    exit 1
  fi
  printf 'feature|cpu-usage-fix|/usr/share/rpcd/ucode/luci\n' |
    tee -a "${firmware_contents_summary}"

  local cf_optimize_rpc="${rootfs_dir}/usr/share/rpcd/ucode/cf_optimize"
  local cf_optimize_render="${rootfs_dir}/usr/share/cf_optimize/render_status.uc"
  if [ ! -f "${cf_optimize_rpc}" ] || ! grep -qF 'getStatus:' "${cf_optimize_rpc}"; then
    echo "Firmware CF Optimize rpcd backend is missing or invalid: ${cf_optimize_rpc}" >&2
    exit 1
  fi
  if [ ! -x "${cf_optimize_render}" ] || ! grep -qF 'argotunnel' "${cf_optimize_render}"; then
    echo "Firmware CF Optimize renderer is missing, not executable, or lacks the argotunnel guard: ${cf_optimize_render}" >&2
    exit 1
  fi
  if grep -qE 'v2\.argotunnel\.com' "${rootfs_dir}/root/cf_optimize/cf-autoupdate.sh"; then
    echo "Firmware CF Optimize script still writes argotunnel.com to hosts" >&2
    exit 1
  fi
  printf 'feature|cf-optimize|/usr/share/rpcd/ucode/cf_optimize\n' |
    tee -a "${firmware_contents_summary}"

  echo "Verifying required iStore packages and excluded packages in ${rootfs_dir}"
  for package in "${required_packages[@]}"; do
    if ! grep -qxF "P:${package}" "${installed_db}"; then
      echo "Required firmware package is missing: ${package}" >&2
      exit 1
    fi

    version="$(
      awk -v wanted="P:${package}" '
        $0 == wanted { found = 1; next }
        found && /^V:/ { print substr($0, 3); exit }
        found && $0 == "" { exit }
      ' "${installed_db}"
    )"
    printf 'package|%s|%s\n' "${package}" "${version:-unknown}" |
      tee -a "${firmware_contents_summary}"
  done

  for package in "${forbidden_packages[@]}"; do
    if grep -qxF "P:${package}" "${installed_db}"; then
      echo "Package must not be in the firmware (replaced by MaoFan): ${package}" >&2
      exit 1
    fi
  done
  printf 'excluded|argon-and-quickstart|%s\n' "${forbidden_packages[*]}" |
    tee -a "${firmware_contents_summary}"

  for file in "${required_files[@]}"; do
    if [ ! -e "${rootfs_dir}/${file}" ]; then
      echo "Required firmware file is missing: /${file}" >&2
      exit 1
    fi
  done
  for file in "${maofan_required_files[@]}"; do
    printf 'file|/%s\n' "${file}" | tee -a "${firmware_contents_summary}"
  done
  printf 'feature|maofan|%s\n' "${MAOFAN_TAG:-unknown}" | tee -a "${firmware_contents_summary}"

  # The packages are unpacked into the image instead of installed, so nothing
  # runs their postinst scripts: make sure the embedded files kept their
  # executable bits and that the first-boot script performs the postinst work.
  for file in "${maofan_executables[@]}"; do
    if [ ! -x "${rootfs_dir}/${file}" ]; then
      echo "MaoFan file is not executable: /${file}" >&2
      exit 1
    fi
  done

  if ! grep -qF "uci -q set luci.main.mediaurlbase='/luci-static/maofan'" "${firstboot_file}" ||
    ! grep -qF 'maofan-collector' "${firstboot_file}"; then
    echo "Firmware first-boot script does not activate MaoFan or its collector: ${firstboot_file}" >&2
    exit 1
  fi
  printf 'firstboot|maofan-default-theme|/luci-static/maofan\n' |
    tee -a "${firmware_contents_summary}"

  for leftover in \
    "${rootfs_dir}/etc/uci-defaults/30_luci-theme-argon" \
    "${rootfs_dir}/usr/lib/lua/luci/controller/quickstart.lua" \
    "${rootfs_dir}/usr/share/luci/menu.d/luci-app-quickstart.json" \
    "${rootfs_dir}/etc/init.d/quickstart" \
    "${rootfs_dir}/www/luci-static/argon"; do
    if [ -e "${leftover}" ]; then
      echo "Removed component is still in the firmware: ${leftover}" >&2
      exit 1
    fi
  done
}

if [ "${BUILD_UPSTREAM_PACKAGES}" = "1" ]; then
  configure_upstream_apk_repositories
  download_upstream_release_apks
  build_upstream_sdk_packages
else
  echo "Upstream package refresh disabled; using ImmortalWrt release feeds only" | tee -a "${upstream_summary}"
fi

set_config() {
  local key="$1"
  local value="$2"

  if grep -q "^${key}=" "${workdir}/.config"; then
    sed -i "s|^${key}=.*|${key}=${value}|" "${workdir}/.config"
  elif grep -q "^# ${key} is not set" "${workdir}/.config"; then
    sed -i "s|^# ${key} is not set|${key}=${value}|" "${workdir}/.config"
  else
    echo "${key}=${value}" >> "${workdir}/.config"
  fi
}

unset_config() {
  local key="$1"

  if grep -q "^${key}=" "${workdir}/.config"; then
    sed -i "s|^${key}=.*|# ${key} is not set|" "${workdir}/.config"
  elif ! grep -q "^# ${key} is not set" "${workdir}/.config"; then
    echo "# ${key} is not set" >> "${workdir}/.config"
  fi
}

echo "Restricting ImageBuilder output to one PVE-friendly image"
unset_config CONFIG_TARGET_ROOTFS_TARGZ
unset_config CONFIG_TARGET_ROOTFS_SQUASHFS
set_config CONFIG_TARGET_ROOTFS_EXT4FS y
set_config CONFIG_TARGET_IMAGES_GZIP y
set_config CONFIG_GRUB_IMAGES y
unset_config CONFIG_GRUB_EFI_IMAGES
unset_config CONFIG_ISO_IMAGES
unset_config CONFIG_QCOW2_IMAGES
unset_config CONFIG_VDI_IMAGES
unset_config CONFIG_VMDK_IMAGES
unset_config CONFIG_VHDX_IMAGES
set_config CONFIG_TARGET_BOOTFS_PARTSIZE 128
set_config CONFIG_TARGET_ROOTFS_PARTSIZE "${ROOTFS_PARTSIZE}"

if [ -d "${workspace}/files" ]; then
  rsync -a "${workspace}/files/" "${custom_files}/"
fi

echo "Embedding Homepage API plugin files from ${HOMEPAGE_API_REPO}"
git clone --depth 1 "https://github.com/${HOMEPAGE_API_REPO}.git" "${workdir}/homepage-api"
homepage_api_commit="$(git -C "${workdir}/homepage-api" rev-parse HEAD)"
rsync -a "${workdir}/homepage-api/root/" "${custom_files}/"
mkdir -p "${custom_files}/www"
rsync -a "${workdir}/homepage-api/htdocs/" "${custom_files}/www/"

echo "Embedding CF Optimize plugin files from ${CF_OPTIMIZE_REPO}"
git clone --depth 1 "https://github.com/${CF_OPTIMIZE_REPO}.git" "${workdir}/cf-optimize"
cf_optimize_commit="$(git -C "${workdir}/cf-optimize" rev-parse HEAD)"
rsync -a "${workdir}/cf-optimize/root/" "${custom_files}/"
mkdir -p "${custom_files}/www"
rsync -a "${workdir}/cf-optimize/htdocs/" "${custom_files}/www/"

echo "Embedding Open-Box from ${OPENBOX_REPO}"
openbox_release_json="$(github_api_curl --retry 3 "https://api.github.com/repos/${OPENBOX_REPO}/releases/latest" || true)"
if [ -n "${openbox_release_json}" ]; then
  openbox_tag="$(
    printf '%s\n' "${openbox_release_json}" |
      "${PYTHON_BIN}" -c 'import json,sys; print(json.load(sys.stdin).get("tag_name", "unknown"))'
  )"
  openbox_asset_url="$(
    printf '%s\n' "${openbox_release_json}" |
      "${PYTHON_BIN}" -c 'import json,sys; data=json.load(sys.stdin); matches=[a for a in data.get("assets", []) if a.get("name") == "open-box-linux-x64.tar.gz"]; print(matches[0]["browser_download_url"] if matches else "")'
  )"
  if [ -n "${openbox_asset_url}" ]; then
    echo "Downloading Open-Box (${openbox_tag}): ${openbox_asset_url}"
    mkdir -p "${workdir}/openbox-download" "${custom_files}/opt/open-box"
    curl -fL --retry 3 -o "${workdir}/openbox-download/open-box.tar.gz" "${openbox_asset_url}"
    tar -xzf "${workdir}/openbox-download/open-box.tar.gz" -C "${custom_files}/opt/open-box"

    mkdir -p "${custom_files}/etc/init.d" \
             "${custom_files}/usr/share/luci/menu.d" \
             "${custom_files}/usr/share/rpcd/acl.d" \
             "${custom_files}/www/luci-static/resources/view/openbox"

    cp -f "${custom_files}/opt/open-box/openwrt/initd/openbox" "${custom_files}/etc/init.d/openbox"
    cp -f "${custom_files}/opt/open-box/openwrt/initd/openbox-panel" "${custom_files}/etc/init.d/openbox-panel"

    cp -f "${custom_files}/opt/open-box/openwrt/luci/root/usr/share/luci/menu.d/luci-app-openbox.json" \
          "${custom_files}/usr/share/luci/menu.d/luci-app-openbox.json"
    cp -f "${custom_files}/opt/open-box/openwrt/luci/root/usr/share/rpcd/acl.d/luci-app-openbox.json" \
          "${custom_files}/usr/share/rpcd/acl.d/luci-app-openbox.json"
    if [ -d "${custom_files}/opt/open-box/openwrt/luci/htdocs/luci-static/resources/view/openbox" ]; then
      cp -rf "${custom_files}/opt/open-box/openwrt/luci/htdocs/luci-static/resources/view/openbox/." \
            "${custom_files}/www/luci-static/resources/view/openbox/"
    fi

    for script_file in \
      "${custom_files}/etc/init.d/openbox" \
      "${custom_files}/etc/init.d/openbox-panel" \
      "${custom_files}/opt/open-box/update.sh" \
      "${custom_files}/opt/open-box/uninstall.sh"; do
      [ -f "${script_file}" ] && chmod +x "${script_file}"
    done

    printf 'release-tar|open-box|https://github.com/%s|%s|open-box-linux-x64.tar.gz\n' "${OPENBOX_REPO}" "${openbox_tag}" >> "${upstream_summary}"
  fi
fi

echo "Embedding MaoFan theme and dashboard from ${MAOFAN_REPO}"
maofan_dir="${run_root}/maofan"
rm -rf "${maofan_dir}"
mkdir -p "${maofan_dir}"

if [ "${MAOFAN_VERSION}" = "latest" ]; then
  maofan_tag="$(
    github_api_curl --retry 3 "https://api.github.com/repos/${MAOFAN_REPO}/releases/latest" |
      "${PYTHON_BIN}" -c 'import json,sys; tag=json.load(sys.stdin).get("tag_name", ""); print(tag)'
  )"
else
  maofan_tag="v${MAOFAN_VERSION#v}"
fi
maofan_version="${maofan_tag#v}"
case "${maofan_version}" in
  *[!0-9.]*|'')
    echo "Could not resolve the MaoFan release tag (got '${maofan_tag}')" >&2
    exit 1
    ;;
esac
MAOFAN_TAG="${maofan_tag}"

# Asset names follow the upstream release layout. The package release suffix
# (-r1, -r2, ...) is read from SHA256SUMS.txt instead of being assumed. The STUN
# helper is selected by the image target architecture.
case "${TARGET_PATH}" in
  x86/64) maofan_stun_asset="maofan-stun-linux-amd64" ;;
  *)
    echo "MaoFan STUN helper is not mapped for target ${TARGET_PATH}" >&2
    exit 1
    ;;
esac
maofan_base_url="https://github.com/${MAOFAN_REPO}/releases/download/${maofan_tag}"

curl -fL --retry 3 -o "${maofan_dir}/SHA256SUMS.txt" "${maofan_base_url}/SHA256SUMS.txt"
maofan_assets=()
for package_name in maofan-data luci-app-maofan luci-theme-maofan; do
  package_asset="$(sed -n "s/^[0-9a-f]\{64\}  ${package_name}_${maofan_version}-r[0-9]\+_all\.ipk\$/&/p" "${maofan_dir}/SHA256SUMS.txt" | awk '{print $2}' | head -n 1)"
  if [ -z "${package_asset}" ]; then
    echo "MaoFan SHA256SUMS.txt has no entry for ${package_name}_${maofan_version}-r*_all.ipk" >&2
    exit 1
  fi
  maofan_assets+=("${package_asset}")
done
maofan_assets+=("${maofan_stun_asset}")
for asset in "${maofan_assets[@]}"; do
  echo "Downloading MaoFan asset: ${asset}"
  curl -fL --retry 3 -o "${maofan_dir}/${asset}" "${maofan_base_url}/${asset}"
done

# Verification is mandatory: every asset must have exactly one entry in the
# upstream SHA256SUMS.txt and must match it, otherwise the build stops here.
: > "${maofan_dir}/verify.sums"
for asset in "${maofan_assets[@]}"; do
  entries="$(grep -c "  ${asset}\$" "${maofan_dir}/SHA256SUMS.txt" || true)"
  if [ "${entries}" != "1" ]; then
    echo "MaoFan SHA256SUMS.txt must contain exactly one entry for ${asset}, found ${entries}" >&2
    exit 1
  fi
  grep "  ${asset}\$" "${maofan_dir}/SHA256SUMS.txt" >> "${maofan_dir}/verify.sums"
done
(
  cd "${maofan_dir}"
  sha256sum --strict -c verify.sums
)

# The .ipk files are gzipped tar archives (./debian-binary, ./control.tar.gz,
# ./data.tar.gz). Only data.tar.gz is unpacked, into the image file tree, so
# the package payload lands exactly where the upstream installer puts it.
maofan_manifest="${custom_files}/etc/maofan/installed-files.list"
mkdir -p "${custom_files}/etc/maofan"
: > "${maofan_dir}/manifest.raw"
for package_file in "${maofan_assets[@]:0:3}"; do
  package_dir="${maofan_dir}/unpack/${package_file%.ipk}"
  mkdir -p "${package_dir}"
  tar -xzf "${maofan_dir}/${package_file}" -C "${package_dir}"
  [ -f "${package_dir}/data.tar.gz" ] || {
    echo "MaoFan package ${package_file} does not contain data.tar.gz" >&2
    exit 1
  }
  # Refuse anything that could escape the image root before unpacking it.
  if tar -tzf "${package_dir}/data.tar.gz" | grep -Eq '(^/|(^|/)\.\.(/|$))'; then
    echo "MaoFan package ${package_file} contains an unsafe path" >&2
    exit 1
  fi
  tar -tzf "${package_dir}/data.tar.gz" | sed -n 's:^\./:/:p' >> "${maofan_dir}/manifest.raw"
  tar -xzf "${package_dir}/data.tar.gz" -C "${custom_files}/" --no-same-owner
done

# Same manifest format as install.sh: absolute, unique, existing files only.
while IFS= read -r manifest_path; do
  [ -f "${custom_files}${manifest_path}" ] && printf '%s\n' "${manifest_path}"
done < "${maofan_dir}/manifest.raw" | sort -u > "${maofan_manifest}"
[ -s "${maofan_manifest}" ] || {
  echo "MaoFan file manifest is empty" >&2
  exit 1
}

# stun.uc calls /usr/libexec/maofan-stun by this exact path. The helper is a
# plain downloaded binary, so its mode has to be set here (the unpacked package
# files already carry their own mode bits).
install -m 0755 "${maofan_dir}/${maofan_stun_asset}" "${custom_files}/usr/libexec/maofan-stun"
[ -x "${custom_files}/usr/libexec/maofan-stun" ] || {
  echo "MaoFan STUN helper is not executable after install" >&2
  exit 1
}

# MaoFan is the default theme, so a payload that is missing a required file
# would leave the LuCI pages unusable. This check runs for every build mode,
# including the one that skips verify_firmware_contents.
for maofan_file in \
  "${custom_files}/www/luci-static/maofan/cascade.css" \
  "${custom_files}/usr/share/ucode/luci/template/themes/maofan/header.ut" \
  "${custom_files}/usr/share/luci/menu.d/zzz-luci-app-maofan.json" \
  "${custom_files}/etc/init.d/maofan-collector" \
  "${custom_files}/usr/libexec/rpcd/maofan"; do
  if [ ! -s "${maofan_file}" ]; then
    echo "MaoFan payload is incomplete, missing or empty: ${maofan_file#"${custom_files}"}" >&2
    exit 1
  fi
done

printf 'release-ipk|maofan|https://github.com/%s|%s|%s\n' \
  "${MAOFAN_REPO}" "${maofan_tag}" "${maofan_assets[*]}" >> "${upstream_summary}"

chmod +x \
  "${custom_files}/etc/init.d/homepage-api" \
  "${custom_files}/etc/uci-defaults/90_luci-app-homepage-api" \
  "${custom_files}/usr/libexec/homepage-api/apply" \
  "${custom_files}/usr/bin/update-passwall" \
  "${custom_files}/usr/bin/update-firmware" \
  "${custom_files}/etc/uci-defaults/99-fu550-custom-firmware" \
  "${custom_files}/root/cf_optimize/cf-autoupdate.sh" \
  "${custom_files}/root/cf_optimize/cfst_hosts.sh" \
  "${custom_files}/usr/share/cf_optimize/render_status.uc"

short_sha="$(git -C "${workspace}" rev-parse --short=7 HEAD 2>/dev/null || echo "latest")"
base_tag="immortalwrt-${RELEASE}-${target_dash}-rootfs-${ROOTFS_PARTSIZE}m-${short_sha}"

release_tag_exists() {
  local tag_to_check="$1"
  local target_repo="$2"
  if gh release view "${tag_to_check}" --repo "${target_repo}" >/dev/null 2>&1; then
    return 0
  fi
  if github_api_curl --retry 2 "https://api.github.com/repos/${target_repo}/releases/tags/${tag_to_check}" >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

if [ -n "${FIRMWARE_RELEASE_TAG:-}" ]; then
  firmware_tag="${FIRMWARE_RELEASE_TAG}"
else
  repo="${GITHUB_REPOSITORY:-fu5502/immortalwrt-custom-firmware}"
  if release_tag_exists "${base_tag}" "${repo}"; then
    build_date="$(date -u +'%Y%m%d')"
    tag_candidate="${base_tag}.${build_date}"
    seq=2
    while release_tag_exists "${tag_candidate}" "${repo}"; do
      tag_candidate="${base_tag}.${build_date}.${seq}"
      seq=$((seq + 1))
    done
    firmware_tag="${tag_candidate}"
  else
    firmware_tag="${base_tag}"
  fi
fi

echo "Resolved Firmware Release Tag: ${firmware_tag}"
echo "${firmware_tag}" > "${custom_files}/etc/fu550-firmware-release"
if [ -n "${GITHUB_ENV:-}" ]; then
  echo "FIRMWARE_RELEASE_TAG=${firmware_tag}" >> "${GITHUB_ENV}"
fi

packages="$(
  sed -e 's/#.*$//' -e '/^[[:space:]]*$/d' "${workspace}/config/packages.txt" |
    tr '\n' ' ' |
    sed -e 's/[[:space:]]\+/ /g' -e 's/^ //' -e 's/ $//'
)"
packages="$(trim "${packages} ${upstream_extra_packages}")"

echo "Release: ${RELEASE}"
echo "Requested release: ${requested_release}"
echo "Target: ${TARGET_PATH}"
echo "Profile: ${PROFILE}"
echo "Rootfs partsize: ${ROOTFS_PARTSIZE} MB"
echo "Homepage API commit: ${homepage_api_commit}"
echo "CF Optimize commit: ${cf_optimize_commit}"
echo "MaoFan release: ${MAOFAN_TAG:-not embedded}"
echo "Upstream package refresh: ${BUILD_UPSTREAM_PACKAGES}"
echo "Upstream package sources:"
sed 's/^/  /' "${upstream_summary}"
echo "Packages: ${packages}"

make -C "${workdir}" image \
  PROFILE="${PROFILE}" \
  BOOTFS_PARTSIZE=128 \
  ROOTFS_PARTSIZE="${ROOTFS_PARTSIZE}" \
  PACKAGES="${packages}" \
  FILES="${custom_files}" \
  V=s

if [ "${BUILD_UPSTREAM_PACKAGES}" = "1" ]; then
  verify_firmware_contents
else
  echo "verification|skipped|upstream package refresh disabled" > "${firmware_contents_summary}"
fi

mapfile -t firmware_images < <(
  find "${workdir}/bin/targets" -type f \
    -name '*ext4-combined.img.gz' \
    ! -name '*efi*' \
    | sort
)

if [ "${#firmware_images[@]}" -ne 1 ]; then
  printf 'Expected exactly one ext4-combined.img.gz image, found %s:\n' "${#firmware_images[@]}" >&2
  printf '%s\n' "${firmware_images[@]}" >&2
  exit 1
fi

cp -v "${firmware_images[0]}" "${artifacts}/"
cp -v "${upstream_summary}" "${artifacts}/UPSTREAM-PACKAGES.txt"
cp -v "${firmware_contents_summary}" "${artifacts}/FIRMWARE-CONTENTS.txt"

openbox_tag="$(grep '^release-tar|open-box|' "${upstream_summary}" 2>/dev/null | cut -d'|' -f4 || echo "")"
openclash_tag="$(grep '^release-apk|openclash|' "${upstream_summary}" 2>/dev/null | cut -d'|' -f4 || echo "")"
passwall_commit="$(grep '^sdk-feed|passwall|' "${upstream_summary}" 2>/dev/null | cut -d'|' -f5 || echo "")"

cat > "${artifacts}/upstream-fingerprint.json" <<EOF
{
  "schema_version": "1",
  "generated_at": "$(date -u +'%Y-%m-%dT%H:%M:%SZ')",
  "firmware_tag": "${firmware_tag}",
  "immortalwrt_release": "${RELEASE}",
  "openbox_tag": "${openbox_tag}",
  "openclash_tag": "${openclash_tag}",
  "passwall_commit": "${passwall_commit}",
  "homepage_api_commit": "${homepage_api_commit}",
  "cf_optimize_commit": "${cf_optimize_commit}",
  "maofan_tag": "${MAOFAN_TAG:-}",
  "local_sha": "${GITHUB_SHA:-$(git -C "${workspace}" rev-parse HEAD 2>/dev/null || echo "unknown")}"
}
EOF

(
  cd "${artifacts}"
  sha256sum * > SHA256SUMS.txt
)

cat > "${artifacts}/BUILD-INFO.txt" <<EOF
ImmortalWrt custom firmware
Requested release: ${requested_release}
Resolved release: ${RELEASE}
Target: ${TARGET_PATH}
Profile: ${PROFILE}
Rootfs partsize: ${ROOTFS_PARTSIZE} MB
ImageBuilder: ${IMAGEBUILDER_URL}
SDK: ${SDK_URL}
Homepage API source: https://github.com/${HOMEPAGE_API_REPO}
Homepage API commit: ${homepage_api_commit}
CF Optimize source: https://github.com/${CF_OPTIMIZE_REPO}
CF Optimize commit: ${cf_optimize_commit}
MaoFan source: https://github.com/${MAOFAN_REPO}
MaoFan release: ${MAOFAN_TAG:-}
MaoFan default theme: /luci-static/maofan
Upstream package refresh: ${BUILD_UPSTREAM_PACKAGES}
Upstream apk repository config: ${UPSTREAM_APK_REPOSITORIES_FILE}
Upstream release apk config: ${UPSTREAM_RELEASE_APKS_FILE}
Upstream SDK package config: ${UPSTREAM_SDK_PACKAGES_FILE}
Firmware content verification: FIRMWARE-CONTENTS.txt
Commit: ${GITHUB_SHA:-local}
EOF

{
  echo
  echo "Upstream package sources:"
  cat "${upstream_summary}"
} >> "${artifacts}/BUILD-INFO.txt"
