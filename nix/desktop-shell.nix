{
  lib,
  pkgs,
  buildInputs,
  nativeBuildInputs,
  wrapperPackages,
  pnpmConfigHook,
  fetchPnpmDeps,
  ...
}:
let
  pname = "shade-shell";
  version = (lib.importJSON ../package.json).version;
  domain = "com.caioasmuniz.shade_shell";
  gresource = "${lib.getDev pkgs.glib}/bin/gresource";
  clipboardPython = pkgs.python3.withPackages (p: [
    p.cryptography
    p.pycryptodome
  ]);
  windowThumbnail = pkgs.stdenv.mkDerivation {
    pname = "shade-window-thumbnail";
    inherit version;
    src = ../apps/share-picker/native;
    strictDeps = true;
    dontConfigure = true;
    nativeBuildInputs = [
      pkgs.pkg-config
      pkgs.wayland-scanner
    ];
    buildInputs = [
      pkgs.wayland
      pkgs.libpng
    ];

    buildPhase = ''
      runHook preBuild
      for protocol in ext-foreign-toplevel-list ext-image-capture-source ext-image-copy-capture; do
        xml="${pkgs.wayland-protocols}/share/wayland-protocols/staging/$protocol/$protocol-v1.xml"
        wayland-scanner client-header "$xml" "$protocol-v1-client-protocol.h"
        wayland-scanner private-code "$xml" "$protocol-v1-protocol.c"
      done
      $CC -std=c11 -O2 -Wall -Wextra -Werror \
        $(pkg-config --cflags wayland-client libpng) \
        shade-window-thumbnail.c ./*-v1-protocol.c \
        -o shade-window-thumbnail \
        $(pkg-config --libs wayland-client libpng)
      runHook postBuild
    '';

    doCheck = true;
    checkPhase = ''
      runHook preCheck
      $CC -std=c11 -O2 -Wall -Wextra -Werror -UNDEBUG \
        $(pkg-config --cflags wayland-client libpng) \
        shade-window-thumbnail-test.c ./*-v1-protocol.c \
        -o shade-window-thumbnail-test \
        $(pkg-config --libs wayland-client libpng)
      ./shade-window-thumbnail-test
      runHook postCheck
    '';

    installPhase = ''
      runHook preInstall
      install -Dm755 shade-window-thumbnail "$out/bin/shade-window-thumbnail"
      runHook postInstall
    '';

    meta = {
      description = "Bounded native Wayland window thumbnails for the Shade share picker";
      license = lib.licenses.gpl3Only;
      platforms = lib.platforms.linux;
      mainProgram = "shade-window-thumbnail";
    };
  };
  # Excluding build/dist/result by name at any depth keeps locally generated
  # artifacts (cleanSourceWith ignores .gitignore) out of the build; the repo
  # tracks no source directory with these names.
  src = lib.cleanSourceWith {
    filter =
      path: type:
      let
        base = baseNameOf path;
      in
      !(
        lib.hasSuffix "~" base
        || lib.hasSuffix ".o" base
        || lib.hasSuffix ".so" base
        || lib.hasSuffix ".qcow2" base
        || base == ".git"
        || base == "CVS"
        || base == ".svn"
        || base == ".hg"
        || base == ".DS_Store"
        || base == "__pycache__"
        || base == "node_modules"
        || base == "build"
        || base == "dist"
        || base == "@girs"
        || base == ".direnv"
        || base == "test-output"
        || base == "result"
        || lib.hasPrefix "result-" base
      );
    src = ../.;
  };

  entries = {
    "shade-shell" = "apps/shell/src/main.ts";
    "shade-shell-compositor" = "apps/shell/src/compositor.ts";
    "shade-shell-greet" = "apps/greeter/src/main.ts";
    "shade-shell-share-picker" = "apps/share-picker/src/main.ts";
    "shade-shell-auth-worker" = "apps/shell/src/authWorker.ts";
  };

  # Build a define-flag pair with a JS-string-literal value for rolldown.
  # Example: mkDefine "import.meta.name" "shade-shell"
  #   produces: -d "import.meta.name=\"shade-shell\""
  mkDefine = key: value: "-d " + ''"${key}=\"${value}\""'';

  # Each entry gets a name define plus the common defines.
  mkEntryCommands = name: entry: ''
    echo "building ${name} from ${entry}"
    node "$PWD/node_modules/gnim/dist/bin/gnim.js" bundle "${entry}" \
      --id "${domain}" \
      ${mkDefine "import.meta.name" name} \
      ${mkDefine "import.meta.version" version} \
      ${mkDefine "import.meta.domain" domain} \
      ${mkDefine "import.meta.datadir" "$out/share"} \
      ${mkDefine "import.meta.bindir" "$out/bin"} \
      -o "${name}.gresource"
    for resource in $(${gresource} list "${name}.gresource"); do
      case "$resource" in
        *.js) ;;
        *) continue ;;
      esac
      ${gresource} extract "${name}.gresource" "$resource" > bundle-imports.js
      node ${./check-bundle-imports.mjs} bundle-imports.js "${name}:$resource"
    done
    node "$PWD/node_modules/gnim/dist/bin/gnim.js" exe "$out/share/${domain}/${name}.gresource" \
      -o "${name}" \
      --id "${domain}" --prefix "$out" --datadir share --libdir lib
  '';

  # Install commands for each entry.
  mkInstallCommands = name: _: ''
    install -Dm755 ${name} $out/bin/${name}
    install -Dm644 ${name}.gresource $out/share/${domain}/${name}.gresource
  '';
in
pkgs.stdenv.mkDerivation {
  inherit
    pname
    version
    buildInputs
    nativeBuildInputs
    ;
  src = pkgs.stdenv.mkDerivation {
    inherit src pname version;
    nativeBuildInputs = with pkgs; [
      pnpmConfigHook
      pnpm_10
    ];

    CI = "true";

    pnpmDeps = fetchPnpmDeps {
      inherit pname version src;
      pnpm = pkgs.pnpm_10;
      fetcherVersion = 4;
      hash = "sha256-2EnPa0BRrbcHhSd8cHX+rdmIsBybLNOBLiG4rEdfxQI=";
    };

    installPhase = ''
      mkdir -p $out
      cp -r . $out
    '';
  };

  buildPhase = ''
    runHook preBuild

    ${lib.concatStringsSep "\n" (lib.mapAttrsToList mkEntryCommands entries)}

    for dir in packages/core/src/settings packages/services/src/settings \
             packages/services/src/location packages/services/src/time; do
      node "$PWD/node_modules/gnim/dist/bin/gnim.js" schemas "$dir" \
        -o schema-out \
        ${mkDefine "import.meta.domain" domain} \
        ${mkDefine "import.meta.datadir" "$out/share"} \
        ${mkDefine "import.meta.bindir" "$out/bin"}
    done

    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall

    mkdir -p $out/bin $out/share/applications \
      $out/share/polkit-1/actions $out/share/glib-2.0/schemas \
      $out/share/shade-shell

    ${lib.concatStringsSep "\n" (lib.mapAttrsToList mkInstallCommands entries)}

    install -Dm644 packages/services/src/clipboard/cryptoWorker.py \
      "$out/libexec/shade-clipboard-crypto.py"
    makeWrapper "${clipboardPython}/bin/python3" "$out/bin/shade-clipboard-crypto" \
      --add-flags "$out/libexec/shade-clipboard-crypto.py"

    install -Dm644 packages/services/src/bitwarden/worker.py \
      "$out/libexec/shade-bitwarden-worker.py"
    makeWrapper "${pkgs.python3}/bin/python3" "$out/bin/shade-bitwarden-worker" \
      --add-flags -I \
      --add-flags "$out/libexec/shade-bitwarden-worker.py" \
      --prefix PATH : "${pkgs.bitwarden-cli}/bin"

    install -Dm644 schema-out/*.gschema.xml \
      -t $out/share/glib-2.0/schemas/
    glib-compile-schemas $out/share/glib-2.0/schemas

    substitute data/desktop.in.desktop $out/share/applications/${domain}.desktop \
      --replace-fail '@name@' 'Configurações do Shade' \
      --replace-fail '@comment@' 'Abrir as configurações do Shade' \
      --replace-fail '@exe@' "$out/bin/${pname} toggle settings"

    install -Dm644 data/shade-shell/wp-day.jpg data/shade-shell/wp-night.jpg \
      -t $out/share/shade-shell

    install -Dm644 data/shade-shell/sounds/*.wav -t $out/share/shade-shell/sounds

    mkdir -p $out/share/shade-shell/icons
    install -Dm644 assets/icons/*.svg -t $out/share/shade-shell/icons

    install -Dm755 data/shade-conservation-toggle \
      $out/bin/shade-conservation-toggle

    substitute data/org.shade-shell.policy.in \
      $out/share/polkit-1/actions/org.shade-shell.policy \
      --subst-var-by bindir $out/bin

    runHook postInstall
  '';

  preFixup = ''
    gappsWrapperArgs+=(
      --prefix XDG_DATA_DIRS : "${pkgs.glycin-loaders}/share"
      --prefix XDG_DATA_DIRS : "${pkgs.adwaita-icon-theme}/share"
      --prefix PATH : ${lib.makeBinPath (wrapperPackages ++ [ windowThumbnail ])}
      --prefix LD_PRELOAD :
      "${pkgs.gtk4-layer-shell}/lib/libgtk4-layer-shell.so"
    )
  '';
  postFixup = ''
    mv "$out/bin/shade-shell" "$out/bin/.shade-shell-ui"
    cat > "$out/bin/shade-shell" <<'EOF'
    #!${pkgs.runtimeShell}
    if [ "''${1-}" = compositor ]; then
      exec @out@/bin/shade-shell-compositor "$@"
    fi
    exec @out@/bin/.shade-shell-ui "$@"
    EOF
    substituteInPlace "$out/bin/shade-shell" --replace-fail @out@ "$out"
    chmod 755 "$out/bin/shade-shell"
    # Keep the non-GTK worker outside wrapGAppsHook's preload/wrapper pass.
    ln -s "${windowThumbnail}/bin/shade-window-thumbnail" "$out/bin/shade-window-thumbnail"
  '';

  passthru.windowThumbnail = windowThumbnail;

  meta = {
    mainProgram = pname;
    description = "Shade — Skill's Hyprland Adwaita Desktop Environment";
    homepage = "https://github.com/caioasmuniz/shade";
    license = lib.licenses.gpl3Only;
    platforms = lib.platforms.linux;
    maintainers = [ ];
  };
}
