# Arquitetura

## Camadas

```
┌─────────────────────────────────────────────────────────────┐
│ Electron: bandeja, janela de progresso, autostart           │
├─────────────────────────────────────────────────────────────┤
│ CLI (commander)                                             │
├─────────────────────────────────────────────────────────────┤
│ API Fastify (127.0.0.1) + WebDAV (127.0.0.1)                │
├─────────────────────────────────────────────────────────────┤
│ VolumeService · Uploader · Downloader · TransferManager     │
├─────────────────────────────────────────────────────────────┤
│ Planner · ManifestStore · AccountManager · Vault            │
├─────────────────────────────────────────────────────────────┤
│ SQLite (node:sqlite) · spool em disco · provedores          │
├─────────────────────────────────────────────────────────────┤
│ ProviderRegistry: local (demo/testes), google_drive         │
└─────────────────────────────────────────────────────────────┘
```

O volume montado pelo rclone fala WebDAV com o processo principal. O WebDAV traduz caminhos para `entries`, lê objetos via `Downloader` e grava via `Uploader`. Não existe cache de arquivo inteiro: leitura e escrita são streams com spool temporário em `data/spool`.

## Modelo local

Arquivo SQLite em `data/cloudhd.db`:

| Tabela          | Papel                                               |
| --------------- | --------------------------------------------------- |
| `accounts`      | conta, e-mail, cota, status, token cifrado          |
| `objects`       | arquivo lógico: tamanho, SHA-256, tamanho do pedaço |
| `chunks`        | pedaço: índice, tamanho, SHA-256, conta e ID remoto |
| `entries`       | árvore visível: pastas e arquivos, nomes e mtimes   |
| `provider_apps` | Client ID/Secret OAuth por provedor                 |
| `settings`      | preferências persistidas                            |

`entries` é o que o usuário vê; `objects`/`chunks` são o mapa de reconstrução. Um arquivo pode ser substituído ou renomeado sem mover pedaços.

Cada objeto também ganha um manifesto JSON em `data/manifests/<object-id>.json`, com contas, pedaços e IDs remotos. O manifesto é exportável pelo painel e serve como recuperação independente do banco.

## Upload

1. O pedaço de origem é lido como stream e gravado no spool.
2. `planChunks` distribui pedaços do tamanho configurado (padrão 1 GiB, mínimo 8 MiB, alinhado a 256 KiB) entre contas com cota livre acima da margem de segurança (padrão 128 MiB).
3. Cada pedaço é enviado à conta escolhida e verificado por SHA-256 local.
4. O objeto é marcado `completed` e o manifesto é escrito.
5. A entrada só aparece no volume depois que todos os pedaços estão confirmados.

Se uma conta falhar no meio, o upload tenta outra conta com espaço. Se o arquivo todo falhar, o objeto fica `failed` e o spool é limpo.

## Download

1. `Downloader` baixa os pedaços necessários em paralelo (`downloadConcurrency`, padrão 3).
2. Cada pedaço é verificado contra o SHA-256 registrado; falha dispara uma nova tentativa.
3. Os pedaços são concatenados em um arquivo temporário.
4. O SHA-256 do arquivo final é comparado com o objeto antes do `rename` atômico.
5. Em leituras parciais (rclone/WebDAV Range), apenas os pedaços que cruzam o intervalo são baixados.

## Cotas

A cota de cada conta vem do provedor e é atualizada a cada 5 minutos e após uploads. O plano usa `livre - margem`; nunca planeja a margem. Isso evita falha quando o Google Drive compartilha cota com Gmail e Fotos ou quando o valor lido está desatualizado.

Se o plano falhar por espaço, o upload força uma atualização de todas as cotas e tenta novamente uma vez.

## WebDAV e montagem

O servidor WebDAV implementa `PROPFIND`, `GET`/`HEAD` com Range, `PUT`, `MKCOL`, `DELETE`, `MOVE`, `LOCK`/`UNLOCK` e `PROPPATCH` mínimo. O objetivo é cobrir o que rclone, Explorer e gerenciadores de arquivos do Linux usam, não ser um servidor DAV completo.

O `MountManager`:

- Verifica FUSE/WinFsp.
- Localiza ou instala rclone em `data/bin`.
- Gera senha ofuscada com `rclone obscure`.
- Sobe `rclone mount :webdav:` com `--vfs-disk-space-total-size` igual à capacidade somada das contas.
- Escolhe letra livre no Windows ou ponto de montagem no Linux.

## Segurança

- API e WebDAV escutam somente em `127.0.0.1`.
- Mutações `/api/*` exigem `X-CloudHD: 1` e origem loopback.
- WebDAV usa Basic auth com senha aleatória de 24 bytes por instalação.
- Refresh tokens, client secret e senha do WebDAV nunca são devolvidos pela API.
- O cofre usa AES-256-GCM com chave de 32 bytes em `secret.key` (`0600`).
- O instalador do rclone valida SHA-256 contra o `SHA256SUMS` oficial.
- Nada é executado por shell: `execFile`/`spawn` com argumentos.

Limitações conhecidas:

- Basic auth do WebDAV não usa TLS, mas o tráfego não sai da interface loopback.
- A montagem depende de um processo rclone externo; se ele morrer, o CloudHD marca `error` e permite remontar.
- O painel não tem autenticação própria porque só aceita loopback; qualquer processo local do mesmo usuário pode acessá-lo.

## Decisões

- **Node + Electron** para compartilhar o motor entre CLI, servidor e desktop.
- **rclone como cliente de montagem** em vez de FUSE nativo: uma implementação por sistema, com comportamento conhecido e atualização independente.
- **WebDAV como contrato interno** para desacoplar o motor do mecanismo de montagem.
- **SQLite síncrono** (`node:sqlite`) para metadados transacionais sem servidor.
- **Fragmentos opacos** (`.part`) e manifesto explícito para reconstrução auditável.
