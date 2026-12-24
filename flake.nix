{
  description = "Shade - Skill's Hyprland Adwaita Desktop Environment";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs?ref=nixos-unstable";
    astal = {
      url = "github:aylur/astal";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    hyprland = {
      url = "github:hyprwm/Hyprland";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      astal,
      ...
    }@inputs:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      hyprlandPackages = inputs.hyprland.packages.${system};
      hyprlandPatched = hyprlandPackages.hyprland.overrideAttrs (old: {
        patches = (old.patches or [ ]) ++ [
          ./nix/patches/hyprland-share-border.patch
          ./nix/patches/hyprland-clean-capture.patch
        ];
      });
      # If NM omits an AP BSSID, the patched library falls back to its object path.
      astalNetwork = astal.packages.${system}.network.overrideAttrs (old: {
        patches = (old.patches or [ ]) ++ [ ./nix/patches/astal-network-ap-key.patch ];
      });
      astalHyprland = astal.packages.${system}.hyprland.overrideAttrs (old: {
        patches = (old.patches or [ ]) ++ [
          # Hyprland drops event-socket clients that fall behind; upstream then spins on EOF.
          # Reconnect and resync caches, emitting the add/remove signals missed meanwhile.
          ./nix/patches/astal-hyprland-event-reconnect.patch
          # Hyprland 0.57 sends no number for special and named workspaces, and announces an
          # output only after placing workspaces on it.
          ./nix/patches/astal-hyprland-unnumbered-workspaces.patch
        ];
      });
      xdpHyprland = hyprlandPackages.xdg-desktop-portal-hyprland.overrideAttrs (old: {
        patches = (old.patches or [ ]) ++ [
          ./nix/patches/xdph-picker-owner.patch
          ./nix/patches/xdph-capture-metadata.patch
        ];
      });

      astalPackages = with astal.packages.${system}; [
        apps
        auth
        battery
        bluetooth
        brightness
        cava
        greet
        astalHyprland
        mpris
        astalNetwork
        notifd
        powerprofiles
        quarrel
        tray
        wireplumber
        astal4
        wl
      ];

      nativeBuildInputs = with pkgs; [
        wrapGAppsHook4
        gobject-introspection
        esbuild # gnim schemas cli bundles schema.ts with it
        libxml2 # xmllint, validates the generated gschema
        nodejs
      ];

      buildInputs =
        with pkgs;
        [
          accountsservice
          adwaita-icon-theme
          gsettings-desktop-schemas
          glib
          libadwaita
          libgtop
          libgweather
          libsoup_3
          libglycin-gtk4
          glycin-loaders
          glib-networking
          gtk4
          gtk4-layer-shell
          gjs
          libsecret
        ]
        ++ astalPackages;

      wrapperPackages = with pkgs; [
        hyprlandPatched
        greetd
        bash
        curl
        grim
        slurp
        imagemagick
        libcanberra-gtk3
        wl-screenrec
        wf-recorder
        wayfreeze
        wl-clipboard
        hyprsunset
        hypridle
        matugen
        glib.bin
        uwsm
        pipewire
        wireplumber # wpctl, called by the shell's mixer
        openssl
      ];
    in
    {
      packages.${system} = {
        default = import ./nix/desktop-shell.nix {
          inherit
            pkgs
            buildInputs
            nativeBuildInputs
            wrapperPackages
            ;
          inherit (pkgs) pnpmConfigHook fetchPnpmDeps;
          lib = pkgs.lib;
        };
        hyprland = hyprlandPatched;
        xdg-desktop-portal-hyprland = xdpHyprland;
      };

      nixosModules.default = import ./nix/module.nix inputs;
      homeManagerModules.default = import ./nix/home inputs;

      devShells.${system} = import ./nix/devshell.nix {
        inherit
          pkgs
          buildInputs
          nativeBuildInputs
          wrapperPackages
          ;
      };
      nixosConfigurations.vm-vnc = nixpkgs.lib.nixosSystem {
        inherit system;
        specialArgs = { inherit inputs; };
        modules = [
          ./nix/vm-vnc.nix
        ];
      };

      nixosConfigurations.vm = nixpkgs.lib.nixosSystem {
        inherit system;
        modules = [
          self.nixosModules.default
        ];
      };
    };
}
