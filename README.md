# CloudHD

Um disco virtual que agrega várias contas Google Drive em um único volume. Os arquivos aparecem inteiros no explorador de arquivos, mas são fragmentados, distribuídos entre as contas e reconstruídos sob demanda com verificação SHA-256.

Construído sobre as ideias do [CloudFragment](https://github.com/danrleyof/Cloud-Fragment) (MIT), com uma camada de montagem real via rclone, painel local e empacotamento desktop para Windows e Linux.

## O que ele faz

- Monta um disco real (letra no Windows, ponto de montagem no Linux) usando rclone sobre um servidor WebDAV interno.
- Fragmenta uploads em pedaços alinhados a 256 KiB e escolhe a conta de destino pela cota livre real.
- Verifica cada pedaço no download e o SHA-256 do arquivo final antes de entregar.
- Mantém um painel em `http://127.0.0.1:1997` para contas, arquivos, transferências, montagem e diagnóstico.
- Exibe progresso de cópia no estilo do explorador em uma janela flutuante, disparada por uploads e downloads.
- Guarda refresh tokens e client secret em um cofre local AES-256-GCM.

## Como funciona

```mermaid
flowchart LR
  A[Explorer / arquivo inteiro] --> B[rclone mount<br/>WebDAV local]
  B --> C[CloudHD<br/>API + WebDAV]
  C --> D[Chunk Planner<br/>cota real por conta]
  D --> E1[Conta 1<br/>Google Drive]
  D --> E2[Conta 2<br/>Google Drive]
  D --> E3[Conta N<br/>Google Drive]
  E1 --> F[Downloader<br/>paralelo + SHA-256]
  E2 --> F
  E3 --> F
  F --> G[Arquivo remontado]
  D --> M[Manifesto JSON]
  M --> G
```

1. O Explorer ou o gerenciador de arquivos grava e lê arquivos inteiros no volume montado
   pelo rclone, que fala WebDAV com o CloudHD em `127.0.0.1`.
2. O `Uploader` lê o arquivo em streaming; nunca fica inteiro na memória. O **Chunk Planner**
   consulta a cota livre real de cada conta e distribui os pedaços — alinhados a 256 KiB,
   padrão 1 GiB — guardando uma margem de segurança de 128 MiB por conta.
3. Cada pedaço é enviado à conta escolhida, verificado por SHA-256 e registrado no SQLite
   local (`entries`, `objects`, `chunks`). Se uma conta falhar no meio, o upload tenta outra
   conta com espaço; a entrada só aparece no volume depois que todos os pedaços estão
   confirmados.
4. Um **manifesto JSON** por objeto descreve o arquivo, os pedaços e as contas. Ele é a
   defesa contra perda do banco local e permite reconstruir o arquivo mesmo depois de
   reiniciar; o CloudHD nunca expõe pedaços no volume montado.
5. Na leitura, o `Downloader` baixa em paralelo só os pedaços que cruzam o intervalo pedido
   (Range), verifica cada um por SHA-256, remonta por streaming e só então entrega o arquivo.

Detalhes em [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Requisitos

| Plataforma                 | Runtime de montagem               | Observação                                                 |
| -------------------------- | --------------------------------- | ---------------------------------------------------------- |
| Windows 10/11              | [WinFsp](https://winfsp.dev/rel/) | Instale antes de montar. Letra escolhida automaticamente.  |
| Linux (Debian/Ubuntu/Arch) | fuse3                             | `sudo apt install fuse3` ou `sudo pacman -S fuse3`.        |
| Todos                      | rclone                            | O painel instala automaticamente, ou rode `npm run setup`. |

Node.js 24+ é necessário apenas para rodar a partir do código ou compilar.

## Instalar

Baixe o artefato da sua plataforma na página de releases:

| Plataforma | Arquivos                                                              |
| ---------- | --------------------------------------------------------------------- |
| Windows    | `CloudHD-<versão>-setup-x64.exe`, `CloudHD-<versão>-portable-x64.exe` |
| Linux      | `CloudHD-<versão>-linux-x86_64.AppImage`, `.deb`, `.tar.gz`           |

Os artefatos atuais não são assinados; no Windows, o SmartScreen pode pedir confirmação.

## Compilar

### A partir do código

```bash
npm ci
npm run build
npm start            # CLI + painel, sem bandeja
npm run desktop      # Electron com bandeja (Windows/Linux)
```

Modo demonstração, sem Google Drive:

```bash
CLOUDHD_DEMO=1 npm run dev
```

### Pacotes por plataforma

| Comando                    | Saída                              | Onde rodar                             |
| -------------------------- | ---------------------------------- | -------------------------------------- |
| `npm run pack`             | diretório desempacotado para teste | qualquer SO                            |
| `npm run dist:linux`       | AppImage, deb, tar.gz (x64)        | Linux                                  |
| `npm run dist:linux:arm64` | AppImage, deb, tar.gz (arm64)      | Linux arm64 ou cross-build             |
| `npm run dist:win`         | instalador NSIS + portable (x64)   | Windows; cross-build com Wine no Linux |

O CloudHD suporta Windows e Linux. macOS não faz parte do escopo do projeto. O workflow de release compila cada sistema suportado no runner nativo correspondente.

Artefatos ficam em `release/`. Para limpar:

```bash
npm run clean
```

### Release automatizado

`.github/workflows/release.yml` dispara em tags `v*`, compila em `ubuntu-latest` e `windows-latest`, e publica um rascunho de release com todos os artefatos. As builds são intencionalmente não assinadas; configure `CSC_LINK` e `CSC_KEY_PASSWORD` para assinar o Windows.

Veja [docs/BUILDING.md](docs/BUILDING.md) para detalhes, assinatura e cross-compilação.

## Primeiro uso

1. Abra o CloudHD. O ícone de HD fica na bandeja.
2. Clique no ícone para abrir o painel em `localhost`.
3. Em Configurações, cadastre um app OAuth do Google (Client ID e Secret) com o redirect `http://127.0.0.1:1997/api/oauth/callback/google`.
4. Adicione uma ou mais contas Google. A capacidade exibida cresce com cada conta.
5. Clique em Montar CloudHD. Arraste arquivos para o disco montado.

O escopo solicitado é `drive.file`, suficiente para criar e ler apenas os arquivos que o próprio CloudHD gerencia.

## Estrutura do repositório

```
src/
  cli.ts                 comandos de terminal
  desktop/main.ts        bandeja, janela de progresso, autostart
  core/                  configuração, cofre, banco, planejador, volume
    db/                  SQLite (node:sqlite)
    providers/           local (demo/testes) e google_drive
    transfer/            uploader e downloader fragmentados
    mount/               instalador e gerenciador do rclone
  server/                API Fastify, WebDAV e bootstrap
web/                     painel e overlay de progresso
tests/                   unitários e integração com provider local
docs/                    arquitetura, build e diagnóstico
```

## Scripts

| Script              | Função                               |
| ------------------- | ------------------------------------ |
| `npm run dev`       | painel + WebDAV sem montagem         |
| `npm run desktop`   | Electron com bandeja                 |
| `npm run typecheck` | TypeScript estrito, sem emitir       |
| `npm run lint`      | ESLint em `src`, `tests` e `scripts` |
| `npm test`          | testes unitários e integração        |
| `npm run build`     | compila para `dist/`                 |
| `npm run dist:*`    | instaladores por plataforma          |

## Segurança

- O painel escuta apenas em `127.0.0.1`.
- Mutações da API exigem o cabeçalho `X-CloudHD: 1` e validam a origem.
- O WebDAV usa autenticação Basic com senha aleatória por instalação e só aceita loopback.
- Tokens e segredos são selados com AES-256-GCM; a chave fica em `secret.key` com permissão `0600`.
- Nenhum arquivo inteiro é carregado em memória: upload e download são streaming com spool em disco.

Detalhes em [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Para reportar vulnerabilidades, veja [SECURITY.md](SECURITY.md).

## Documentação

- [Arquitetura](docs/ARCHITECTURE.md)
- [Compilação e empacotamento](docs/BUILDING.md)
- [Diagnóstico](docs/TROUBLESHOOTING.md)
- [Contribuição](CONTRIBUTING.md)

## Licença

MIT. O CloudFragment original é de Danrley Silva, também MIT; os créditos estão em [NOTICE](NOTICE).
