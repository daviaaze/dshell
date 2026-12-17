# Diagnósticos locais

O shell mantém uma trilha local para investigar travamentos e o estado do compartilhamento de tela. Os registros ficam em `$XDG_STATE_HOME/shade-shell/diagnostics/events.jsonl` (normalmente `~/.local/state/shade-shell/diagnostics/events.jsonl`), em JSON Lines. O arquivo e a pasta são privados ao usuário; há até três arquivos rotacionados, com limite aproximado de 1 MiB por arquivo.

A coleta registra eventos de início, prontidão e encerramento; amostras a cada 15 segundos do RSS, CPU e swap do próprio processo; atrasos do loop principal; e mudanças na contagem de fontes de compartilhamento e no watcher. Não registra nomes de aplicativos/fontes, títulos, URLs, clipboard ou conteúdo de tela, e não envia dados pela rede.

Consulte a atividade recente com:

```sh
tail -n 50 "${XDG_STATE_HOME:-$HOME/.local/state}/shade-shell/diagnostics/events.jsonl"
jq -c 'select(.type == "sample" or .type == "stall")' "${XDG_STATE_HOME:-$HOME/.local/state}/shade-shell/diagnostics/events.jsonl"
```

Defina `SHADE_DIAGNOSTICS=0` antes de iniciar o shell para desativar a coleta. A alteração só vale na próxima inicialização.
