{
  pkgs,
  buildInputs,
  nativeBuildInputs,
  wrapperPackages,
  ...
}:
let
  vncdo =
    (pkgs.python3Packages.override {
      overrides = self: super: {
        vncdo = super.vncdo.overridePythonAttrs (old: {
          propagatedBuildInputs = (old.propagatedBuildInputs or [ ]) ++ [ self.service-identity ];
        });
      };
    }).vncdo;
in
{
  default = pkgs.mkShell {
    LD_PRELOAD = "${pkgs.gtk4-layer-shell}/lib/libgtk4-layer-shell.so";

    # glib-networking's GIO module dir is not propagated into the dev shell
    # environment, which leaves libsoup without a TLS backend and breaks
    # HTTPS requests (e.g. GWeather's met.no provider) in dev mode.
    shellHook = ''
      export GIO_EXTRA_MODULES="${pkgs.glib-networking}/lib/gio/modules''${GIO_EXTRA_MODULES:+:$GIO_EXTRA_MODULES}"
    '';

    packages =
      nativeBuildInputs
      ++ buildInputs
      ++ wrapperPackages
      ++ (with pkgs; [
        bitwarden-cli
        libnotify
        pnpm_10
        nixd
        nixfmt-rfc-style
        nix-output-monitor
        d-spy
        graphviz # dot, for scripts/deps-graph.sh rendering
        ffmpeg-headless # inspect timestamped VM screen recordings
        wtype # isolated Wayland virtual-keyboard input
        wlrctl # isolated Wayland virtual-pointer input
        at-spi2-core # private accessibility bus and registry for UI tests
        (python3.withPackages (p: [
          p.cryptography
          p.pycryptodome
        ]))
        python3Packages.mcp
        openssh # ssh client for VM D-Bus testing
        sshpass # password auth for local VM SSH
      ])
      ++ [ vncdo ];
  };
}
