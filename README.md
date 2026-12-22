# Code Mirror

Editor compartilhado em tempo real (estilo dontpad): o que você digita ou envia por upload aparece em todas as abas/dispositivos conectados via WebSocket.

## Uso

```bash
node launcher.js <nome> <porta> [modo-tunel]
```

O acesso público usa um **Cloudflare quick tunnel** (`https://*.trycloudflare.com`), o mesmo modelo do folder-bridge. O `cloudflared` é usado do `PATH` se existir; senão o launcher reaproveita `~/.folder-bridge/bin` ou baixa a release em `~/.code-mirror/bin`.

O primeiro argumento é só o nome da sessão no console. A URL pública é gerada pela Cloudflare e muda a cada execução.

| Modo | Descrição |
|------|-----------|
| `cloudflare` (padrão) | Quick tunnel via `cloudflared` |
| `none` | Só `localhost` / rede local (sem túnel público) |

Exemplos:

```bash
node launcher.js meu-pad 3000
node launcher.js meu-pad 3000 none
```

Variável de ambiente opcional:

- `TUNNEL_MODE` — mesmo que o 3º argumento (`cloudflare` ou `none`)

A URL pública aparece no console e fica salva em `tunnel-url.txt`.

Desde meados de dezembro de 2026 a Cloudflare pode levar vários minutos para publicar o DNS de um quick tunnel novo (`*.trycloudflare.com`). O launcher espera o mesmo hostname ficar acessível e **não** recria o túnel nesse intervalo: reiniciar troca o link e a espera recomeça. Enquanto isso, `http://localhost:<porta>` continua valendo.

## O que mudou na estabilidade

- **Servidor:** backoff exponencial na reconexão do túnel, evita várias reconexões ao mesmo tempo, health check a cada 45s e reconexão proativa se o túnel parar de responder.
- **Cliente:** WebSocket reconecta sem recarregar a página; indicador Online/Offline na barra superior; debounce de 200ms nas digitações.
- **Estado:** texto salvo em `state.json` (restaurado ao reiniciar o servidor).

## Build executável

```bash
npx pkg .
```

Gera `code-mirror.exe` conforme `package.json`.
