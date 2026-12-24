{
  pkgs,
  lib,
  config,
  ...
}:
let
  cfg = config.programs.shade.desktop;
  # Bindings are data (BindSpec) in the compositor seed; the TypeScript model
  # renders them as compositor-native dispatchers. A shell action becomes a
  # Hyprland event the shell already listens to, so its key press spawns nothing.
  #
  # One rule for every arrow chord: Super focuses, Shift takes the window along,
  # Alt goes to a workspace and Ctrl resizes.
  hyprctl = lib.getExe' config.programs.hyprland.package "hyprctl";
  zoom = pkgs.writeShellScript "shade-zoom" ''
    step="$1"
    case "$step" in
      "" | *[!0-9.-]*)
        echo "shade-zoom: step must be a number, got '$step'" >&2
        exit 2
        ;;
    esac
    exec ${hyprctl} eval "local c = hl.get_config('cursor:zoom_factor'); local s = $step; hl.config({ cursor = { zoom_factor = s == 0 and 1 or math.min(4, math.max(1, c + s)) } })"
  '';
  playerctl = "${pkgs.playerctl}/bin/playerctl";
  # Hyprland runs bind commands with the session PATH, so wpctl is not found
  # unless the host happens to install wireplumber.
  wpctl = lib.getExe' pkgs.wireplumber "wpctl";

  categories = {
    apps = "Abrir aplicativos";
    windows = "Controles de janela";
    windowFocus = "Navegação entre janelas";
    workspaces = "Navegação entre espaços de trabalho";
    layout = "Layout";
    system = "Sistema";
    shade = "Shade";
    media = "Mídia e brilho";
    zoom = "Zoom";
  };

  flagsLocked = {
    locked = true;
  };
  flagsLockedRepeating = {
    locked = true;
    repeating = true;
  };
  flagsRepeating = {
    repeating = true;
  };
  flagsMouse = {
    mouse = true;
  };

  # A chord is authored as modifiers plus key; Hyprland's Lua API takes "SUPER + SHIFT + Q".
  bind =
    {
      id,
      mods ? [ ],
      key,
      title,
      category,
      action,
      flags ? null,
    }:
    {
      inherit
        id
        title
        category
        action
        ;
      keys = lib.concatStringsSep " + " (mods ++ [ key ]);
    }
    // lib.optionalAttrs (flags != null) { inherit flags; };

  dispatch =
    name: args:
    {
      type = "hypr-dispatch";
      inherit name;
    }
    // lib.optionalAttrs (args != null) { inherit args; };
  launch = desktopId: {
    type = "launch-app";
    inherit desktopId;
  };
  run = command: {
    type = "command";
    inherit command;
  };
  shell = name: {
    type = "shell-action";
    inherit name;
  };

  shellBind =
    {
      id,
      name ? id,
      mods ? [ ],
      key,
      title,
    }:
    bind {
      inherit
        id
        mods
        key
        title
        ;
      category = categories.shade;
      action = shell name;
    };

  # Hardware keys fire while the session is locked.
  lockedBind =
    {
      id,
      key,
      title,
      command,
      flags ? flagsLocked,
    }:
    bind {
      inherit
        id
        key
        title
        flags
        ;
      category = categories.media;
      action = run command;
    };

  arrows = [
    "left"
    "right"
    "up"
    "down"
  ];
  where = {
    left = "à esquerda";
    right = "à direita";
    up = "acima";
    down = "abaixo";
  };

  appBinds = [
    (bind {
      id = "terminal";
      mods = [ "SUPER" ];
      key = "Return";
      title = "Abrir terminal";
      category = categories.apps;
      action = launch cfg.defaultTerminal;
    })
    (bind {
      id = "browser";
      mods = [ "SUPER" ];
      key = "B";
      title = "Abrir navegador";
      category = categories.apps;
      action = launch cfg.defaultBrowser;
    })
    (bind {
      id = "volume-mixer";
      mods = [
        "SUPER"
        "SHIFT"
      ];
      key = "V";
      title = "Mostrar ou ocultar mixer de volume";
      category = categories.apps;
      action = run "pkill pwvucontrol || pwvucontrol";
    })
    (bind {
      id = "file-manager";
      mods = [ "SUPER" ];
      key = "E";
      title = "Abrir gerenciador de arquivos";
      category = categories.apps;
      action = launch cfg.defaultFileManager;
    })
    (bind {
      id = "code-editor";
      mods = [ "SUPER" ];
      key = "C";
      title = "Abrir editor de código";
      category = categories.apps;
      action = launch cfg.defaultEditor;
    })
  ];

  systemBinds = [
    (bind {
      id = "reload-config";
      mods = [ "SUPER" ];
      key = "Backspace";
      title = "Recarregar configuração do Hyprland";
      category = categories.system;
      action = run "${hyprctl} reload;${pkgs.libnotify}/bin/notify-send 'Hyprland reloaded'";
    })
    (bind {
      id = "restart-shell";
      mods = [
        "SUPER"
        "CTRL"
      ];
      key = "R";
      title = "Reiniciar o Shade";
      category = categories.system;
      action = run "systemctl --user restart shade-shell";
    })
    (bind {
      id = "exit-session";
      mods = [
        "SUPER"
        "SHIFT"
      ];
      key = "Q";
      title = "Sair da sessão";
      category = categories.system;
      # The shell asks first; without a shell to ask, this is still the way out.
      action = run "${lib.getExe' pkgs.systemd "busctl"} --user call --auto-start=no com.caioasmuniz.shade_shell /com/caioasmuniz/shade_shell org.gtk.Actions Activate 'sava{sv}' confirm-logout 0 0 || pkill Hyprland";
    })
  ];

  windowBinds = [
    (bind {
      id = "toggle-floating";
      mods = [
        "SUPER"
        "SHIFT"
      ];
      key = "F";
      title = "Alternar modo flutuante";
      category = categories.windows;
      action = dispatch "toggle-float" null;
    })
    (bind {
      id = "group-toggle";
      mods = [
        "SUPER"
        "SHIFT"
      ];
      key = "G";
      title = "Agrupar ou desagrupar janela";
      category = categories.windows;
      action = dispatch "group-toggle" null;
    })
    (bind {
      id = "group-next";
      mods = [ "SUPER" ];
      key = "G";
      title = "Próxima janela do grupo";
      category = categories.windowFocus;
      action = dispatch "group-next" null;
    })
    (bind {
      id = "close-window";
      mods = [ "SUPER" ];
      key = "Q";
      title = "Fechar janela";
      category = categories.windows;
      action = dispatch "close" null;
    })
    (bind {
      id = "pseudo-tile";
      mods = [
        "SUPER"
        "ALT"
      ];
      key = "P";
      title = "Alternar modo pseudo-ladrilho";
      category = categories.windows;
      action = dispatch "pseudo" null;
    })
    (bind {
      id = "exact-pseudo";
      mods = [
        "SUPER"
        "SHIFT"
      ];
      key = "T";
      title = "Pseudo-ladrilho em 1920x1080";
      category = categories.windows;
      action = dispatch "exact-pseudo" null;
    })
    (bind {
      id = "fullscreen";
      mods = [ "SUPER" ];
      key = "F";
      title = "Alternar tela cheia";
      category = categories.windows;
      action = dispatch "fullscreen" null;
    })
  ];

  # The key left of 1 on ABNT2.
  scratchpadBinds = [
    (bind {
      id = "scratchpad-toggle";
      mods = [ "SUPER" ];
      key = "apostrophe";
      title = "Mostrar ou ocultar scratchpad";
      category = categories.workspaces;
      action = dispatch "toggle-special-workspace" "scratchpad";
    })
    (bind {
      id = "scratchpad-send";
      mods = [
        "SUPER"
        "SHIFT"
      ];
      key = "apostrophe";
      title = "Mover janela para o scratchpad";
      category = categories.windows;
      action = dispatch "move" { workspace = "special:scratchpad"; };
    })
  ];

  layoutBinds = [
    (bind {
      id = "toggle-split";
      mods = [ "SUPER" ];
      key = "S";
      title = "Alternar divisão do layout";
      category = categories.layout;
      action = dispatch "layout" "togglesplit";
    })
  ];

  focusBinds = map (
    dir:
    bind {
      id = "focus-${dir}";
      mods = [ "SUPER" ];
      key = dir;
      title = "Focar janela ${where.${dir}}";
      category = categories.windowFocus;
      action = dispatch "focus" { direction = dir; };
    }
  ) arrows;

  # At the screen edge this carries the window to the next monitor.
  moveBinds = map (
    dir:
    bind {
      id = "move-window-${dir}";
      mods = [
        "SUPER"
        "SHIFT"
      ];
      key = dir;
      title = "Mover janela ${where.${dir}}";
      category = categories.windows;
      action = dispatch "move" { direction = dir; };
    }
  ) arrows;

  workspaceTargets = {
    left = {
      id = "workspace-previous";
      target = "r-1";
      place = "o espaço de trabalho anterior";
    };
    right = {
      id = "workspace-next";
      target = "r+1";
      place = "o próximo espaço de trabalho";
    };
    up = {
      id = "workspace-back";
      target = "previous_per_monitor";
      place = "o último espaço de trabalho usado no monitor";
    };
    down = {
      id = "workspace-empty";
      target = "emptynm";
      place = "um espaço de trabalho vazio";
    };
  }
  // lib.genAttrs (map toString (lib.range 1 9)) (number: {
    id = "workspace-${number}";
    target = number;
    place = "o espaço de trabalho ${number}";
  });
  # Going to a workspace and taking the focused window there differ only by Shift.
  workspaceBinds = lib.concatMap (
    key:
    let
      destination = workspaceTargets.${key};
      mods = [ "SUPER" ] ++ lib.optional (lib.elem key arrows) "ALT";
    in
    [
      (bind {
        inherit (destination) id;
        inherit mods key;
        title = "Ir para ${destination.place}";
        category = categories.workspaces;
        action = dispatch "focus" { workspace = destination.target; };
      })
      (bind {
        id = "move-window-${destination.id}";
        mods = mods ++ [ "SHIFT" ];
        inherit key;
        title = "Mover janela para ${destination.place}";
        category = categories.windows;
        action = dispatch "move" { workspace = destination.target; };
      })
    ]
  ) (arrows ++ map toString (lib.range 1 9));

  shellBinds = [
    (shellBind {
      id = "display-mode-chooser";
      mods = [ "SUPER" ];
      key = "M";
      title = "Escolher modo de exibição";
    })
    (shellBind {
      id = "display-toggle-internal";
      mods = [
        "SUPER"
        "SHIFT"
      ];
      key = "M";
      title = "Ativar ou desativar monitor interno";
    })
    (shellBind {
      id = "display-mode-chooser-key";
      name = "display-mode-chooser";
      key = "XF86Display";
      title = "Escolher modo de exibição";
    })
    # Fn+F7 on the ThinkBook is firmware-mapped to Super+P (libinput: KEY_LEFTMETA + KEY_P).
    (bind {
      id = "display-power-toggle";
      mods = [ "SUPER" ];
      key = "P";
      title = "Apagar ou acender a tela (Fn+F7)";
      category = categories.system;
      flags = flagsLocked;
      # `eval` only builds the dispatcher object and never runs it; `dispatch` does.
      action = run "${hyprctl} dispatch 'hl.dsp.dpms({action=\"toggle\"})'";
    })
    (shellBind {
      id = "lock-session";
      name = "lockscreen";
      mods = [ "SUPER" ];
      key = "L";
      title = "Bloquear tela";
    })
    (shellBind {
      id = "lock-session-escape";
      name = "lock-or-cancel";
      mods = [ "SUPER" ];
      key = "Escape";
      title = "Bloquear tela";
    })
    (shellBind {
      id = "toggle-clipboard";
      mods = [ "SUPER" ];
      key = "V";
      title = "Mostrar ou ocultar área de transferência";
    })
    (shellBind {
      id = "toggle-applauncher";
      mods = [ "SUPER" ];
      key = "Space";
      title = "Mostrar ou ocultar lançador de aplicativos";
    })
    (shellBind {
      id = "toggle-quicksettings";
      mods = [ "SUPER" ];
      key = "A";
      title = "Mostrar ou ocultar controles rápidos";
    })
    (shellBind {
      id = "toggle-notifications";
      mods = [ "SUPER" ];
      key = "N";
      title = "Mostrar ou ocultar notificações";
    })
    (shellBind {
      id = "toggle-bar";
      mods = [ "SUPER" ];
      key = "W";
      title = "Mostrar ou ocultar barra";
    })
    (shellBind {
      id = "next-window";
      mods = [ "SUPER" ];
      key = "TAB";
      title = "Alternar entre janelas";
    })
    (shellBind {
      id = "previous-window";
      mods = [
        "SUPER"
        "SHIFT"
      ];
      key = "TAB";
      title = "Alternar entre janelas, para trás";
    })
    (shellBind {
      id = "toggle-settings";
      mods = [ "SUPER" ];
      key = "comma";
      title = "Mostrar ou ocultar configurações";
    })
    (shellBind {
      id = "screenshot-overlay";
      key = "Print";
      title = "Mostrar ou ocultar painel de captura de tela";
    })
    (shellBind {
      id = "screenshot";
      mods = [
        "SUPER"
        "SHIFT"
      ];
      key = "S";
      title = "Capturar tela";
    })
    (shellBind {
      id = "record";
      mods = [
        "SUPER"
        "SHIFT"
      ];
      key = "R";
      title = "Iniciar ou parar gravação";
    })
    (shellBind {
      id = "record-area";
      mods = [
        "SUPER"
        "SHIFT"
      ];
      key = "P";
      title = "Gravar área selecionada";
    })
  ];

  groupBinds =
    map (
      dir:
      bind {
        id = "group-move-in-${dir}";
        mods = [
          "SUPER"
          "CTRL"
          "ALT"
        ];
        key = dir;
        title = "Mover janela para o grupo ${where.${dir}}";
        category = categories.windows;
        action = dispatch "move" { into_group = dir; };
      }
    ) arrows
    ++ [
      (bind {
        id = "group-move-out";
        mods = [
          "SUPER"
          "CTRL"
          "ALT"
        ];
        key = "G";
        title = "Tirar janela do grupo";
        category = categories.windows;
        action = dispatch "move" { out_of_group = true; };
      })
      (bind {
        id = "group-lock";
        mods = [
          "SUPER"
          "ALT"
        ];
        key = "G";
        title = "Bloquear grupo ativo";
        category = categories.windows;
        action = dispatch "group-lock" null;
      })
    ];

  zoomBinds = [
    (bind {
      id = "zoom-in";
      mods = [ "SUPER" ];
      key = "mouse_up";
      title = "Aumentar zoom";
      category = categories.zoom;
      action = run "${zoom} 0.25";
    })
    (bind {
      id = "zoom-out";
      mods = [ "SUPER" ];
      key = "mouse_down";
      title = "Diminuir zoom";
      category = categories.zoom;
      action = run "${zoom} -0.25";
    })
    (bind {
      id = "zoom-reset";
      mods = [ "SUPER" ];
      key = "0";
      title = "Restaurar zoom";
      category = categories.zoom;
      action = run "${zoom} 0";
    })
  ];

  mediaBinds = [
    (lockedBind {
      id = "media-key-play-pause";
      key = "XF86AudioMedia";
      title = "Reproduzir ou pausar mídia";
      command = "${playerctl} play-pause";
    })
    (lockedBind {
      id = "media-play-pause";
      key = "XF86AudioPlay";
      title = "Reproduzir ou pausar mídia";
      command = "${playerctl} play-pause";
    })
    (lockedBind {
      id = "media-stop";
      key = "XF86AudioStop";
      title = "Parar reprodução";
      command = "${playerctl} stop";
    })
    (lockedBind {
      id = "media-previous";
      key = "XF86AudioPrev";
      title = "Faixa anterior";
      command = "${playerctl} previous";
    })
    (lockedBind {
      id = "media-next";
      key = "XF86AudioNext";
      title = "Próxima faixa";
      command = "${playerctl} next";
    })
    (lockedBind {
      id = "audio-mute";
      key = "XF86AudioMute";
      title = "Silenciar ou reativar o áudio";
      command = "${wpctl} set-mute @DEFAULT_AUDIO_SINK@ toggle";
    })
    (lockedBind {
      id = "microphone-mute";
      key = "XF86AudioMicMute";
      title = "Silenciar ou reativar o microfone";
      command = "${wpctl} set-mute @DEFAULT_AUDIO_SOURCE@ toggle";
    })
    (lockedBind {
      id = "brightness-up";
      key = "XF86MonBrightnessUp";
      title = "Aumentar brilho";
      command = "astal-brightness set +5%";
    })
    (lockedBind {
      id = "brightness-down";
      key = "XF86MonBrightnessDown";
      title = "Diminuir brilho";
      command = "astal-brightness set 5%-";
    })
    (lockedBind {
      id = "volume-up";
      key = "XF86AudioRaiseVolume";
      title = "Aumentar volume";
      command = "${wpctl} set-volume -l '1.0' @DEFAULT_AUDIO_SINK@ 5%+";
      flags = flagsLockedRepeating;
    })
    (lockedBind {
      id = "volume-down";
      key = "XF86AudioLowerVolume";
      title = "Diminuir volume";
      command = "${wpctl} set-volume -l '1.0' @DEFAULT_AUDIO_SINK@ 5%-";
      flags = flagsLockedRepeating;
    })
  ];

  mouseBinds = [
    (bind {
      id = "drag-window";
      mods = [ "SUPER" ];
      key = "mouse:272";
      title = "Arrastar janela";
      category = categories.windows;
      action = dispatch "drag" null;
      flags = flagsMouse;
    })
    (bind {
      id = "resize-window-mouse";
      mods = [ "SUPER" ];
      key = "mouse:273";
      title = "Redimensionar janela com o mouse";
      category = categories.windows;
      action = dispatch "resize" null;
      flags = flagsMouse;
    })
  ];

  resizeStep = {
    left = {
      x = -64;
      y = 0;
    };
    right = {
      x = 64;
      y = 0;
    };
    up = {
      x = 0;
      y = -64;
    };
    down = {
      x = 0;
      y = 64;
    };
  };
  resizeBinds = map (
    dir:
    bind {
      id = "resize-window-${dir}";
      mods = [
        "SUPER"
        "CTRL"
      ];
      key = dir;
      title = "Redimensionar janela ${where.${dir}}";
      category = categories.windows;
      action = dispatch "resize" (resizeStep.${dir} // { relative = true; });
      flags = flagsRepeating;
    }
  ) arrows;

  specs =
    appBinds
    ++ systemBinds
    ++ windowBinds
    ++ scratchpadBinds
    ++ layoutBinds
    ++ focusBinds
    ++ moveBinds
    ++ workspaceBinds
    ++ shellBinds
    ++ groupBinds
    ++ zoomBinds
    ++ mediaBinds
    ++ mouseBinds
    ++ resizeBinds;

  # Same ordering as the model's chord validation: modifiers first, case-insensitive.
  canonicalChord =
    keys:
    let
      rank =
        part:
        {
          CTRL = 0;
          CONTROL = 0;
          SHIFT = 1;
          ALT = 2;
          SUPER = 3;
        }
        .${part} or 10;
    in
    lib.concatStringsSep "+" (
      lib.sort (left: right: rank left < rank right) (
        map (part: lib.toUpper (lib.strings.trim part)) (lib.splitString "+" keys)
      )
    );
  duplicates =
    values: lib.unique (lib.filter (value: lib.count (other: other == value) values > 1) values);
  chordDuplicates = duplicates (map (spec: canonicalChord spec.keys) specs);
  idDuplicates = duplicates (map (spec: spec.id) specs);
in
{
  options.programs.shade.desktop.hyprland.binds.specs = lib.mkOption {
    type = lib.types.listOf (lib.types.attrsOf lib.types.anything);
    default = lib.optionals (cfg.hyprland.enable && cfg.hyprland.binds.enable) specs;
    readOnly = true;
    internal = true;
    description = ''
      Default Hyprland key bindings as compositor seed BindSpec entries. They are
      serialised into /etc/xdg/shade/compositor-seed.json, from which Shade renders
      the compositor Lua and lets the user edit them at runtime.
    '';
  };

  config = lib.mkIf (config.programs.shade.enable && cfg.hyprland.enable) {
    assertions = lib.optionals cfg.hyprland.binds.enable [
      {
        assertion = chordDuplicates == [ ];
        message = "Hyprland key bindings must be unique: ${lib.concatStringsSep "; " chordDuplicates}";
      }
      {
        assertion = idDuplicates == [ ];
        message = "Hyprland bind ids must be unique: ${lib.concatStringsSep "; " idDuplicates}";
      }
    ];
  };
}
