{
  pkgs,
  buildInputs,
  nativeBuildInputs,
  wrapperPackages,
  ...
}:
let
  # glib-networking's GIO module dir is not propagated into the dev shell
  # environment, which leaves libsoup without a TLS backend and breaks
  # HTTPS requests (e.g. GWeather's met.no provider) in dev mode.
  shellHook = ''
    export GIO_EXTRA_MODULES="${pkgs.glib-networking}/lib/gio/modules''${GIO_EXTRA_MODULES:+:$GIO_EXTRA_MODULES}"
  '';

  # What the lint, type check and test commands need.
  checkPackages =
    nativeBuildInputs
    ++ buildInputs
    ++ (with pkgs; [
      pnpm_10
      graphviz # dot, for scripts/deps-graph.sh rendering
      (python3.withPackages (p: [
        p.cryptography
        p.pycryptodome
      ]))
    ]);
in
{
  default = pkgs.mkShell {
    inherit shellHook;
    LD_PRELOAD = "${pkgs.gtk4-layer-shell}/lib/libgtk4-layer-shell.so";

    packages =
      checkPackages
      ++ wrapperPackages
      ++ (with pkgs; [
        bitwarden-cli
        libnotify
        nixd
        nixfmt-rfc-style
        nix-output-monitor
        d-spy
        wtype # isolated Wayland virtual-keyboard input
        wlrctl # isolated Wayland virtual-pointer input
        at-spi2-core # private accessibility bus and registry for UI tests
        ffmpeg-headless # decodes what the recording flow recorded
      ]);
  };

  # Without wrapperPackages: its Hyprland carries our patches, so no binary
  # cache has it and CI would build it from source on every run.
  ci = pkgs.mkShell {
    inherit shellHook;
    packages = checkPackages;
  };
}
