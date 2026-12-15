# Compilação e empacotamento

Plataformas suportadas: **Windows 10/11** e **Linux (Debian/Ubuntu/Arch)**. macOS não faz parte do escopo.

## Pré-requisitos gerais

- Node.js 24 ou superior (o projeto usa `node:sqlite`).
- npm 10 ou superior.
- Git.

```bash
npm ci
npm run typecheck
npm run lint
npm test
```

O build TypeScript gera `dist/`. O Electron carrega `dist/desktop/main.js`; o CLI usa `dist/cli.js`.

## Desenvolvimento

```bash
npm run dev        # serviço + painel, sem montagem
npm run desktop    # Electron com bandeja
```

Na primeira execução do Electron, o binário é baixado para `node_modules/electron/dist`. Para usar um binário próprio:

```bash
ELECTRON_OVERRIDE_DIST_PATH=/caminho/para/electron npm run desktop
```

## Pacotes

Todos os artefatos vão para `release/`.

### Linux

```bash
npm run dist:linux          # arquitetura da máquina host
npm run dist:linux:arm64    # arm64
```

Saídas:

- `CloudHD-<versão>-linux-x86_64.AppImage`
- `CloudHD-<versão>-linux-amd64.deb`
- `CloudHD-<versão>-linux-x64.tar.gz`

Requisitos no sistema de build: `fuse3` para testar a montagem; ferramentas de empacotamento são baixadas pelo electron-builder. Em Arch, `makepkg` e `fakeroot` não são necessários para deb/AppImage.

O AppImage usa FUSE para se auto-montar. Em distribuições sem `libfuse2`:

```bash
./CloudHD-<versão>-linux-x86_64.AppImage --appimage-extract-and-run
```

### Windows

```bash
npm run dist:win
```

Saídas:

- `CloudHD-<versão>-setup-x64.exe` (NSIS, instalação por usuário, sem exigir administrador)
- `CloudHD-<versão>-portable-x64.exe`

No Windows, nenhuma ferramenta extra é necessária além do Node. A partir do Linux, o cross-build funciona com Wine instalado e foi validado com Wine 10; sem Wine, use o runner `windows-latest` do workflow.

O instalador preserva `%APPDATA%\CloudHD` ao desinstalar (`deleteAppDataOnUninstall: false`).

## Assinatura

### Windows

```bash
export CSC_LINK=/caminho/certificado.pfx
export CSC_KEY_PASSWORD='senha'
npm run dist:win
```

Sem certificado, o electron-builder ignora a assinatura e o SmartScreen exibirá aviso na primeira execução.

### Linux

Não há assinatura de código. Distribua checksums junto dos artefatos:

```bash
sha256sum release/* > release/SHA256SUMS
```

## Release via GitHub Actions

O workflow `.github/workflows/release.yml`:

1. Dispara em tags `v*`.
2. Compila Linux x64 e Windows x64 em runners nativos.
3. Sobe os artefatos e cria um rascunho de release com notas geradas.

Para publicar:

```bash
git tag v0.1.0
git push origin v0.1.0
```

Para assinar o instalador Windows, configure os secrets `CSC_LINK` e `CSC_KEY_PASSWORD` no repositório.

## Cross-compilação

| De → Para | Linux         | Windows       |
| --------- | ------------- | ------------- |
| Linux     | sim           | sim, com Wine |
| Windows   | não (use WSL) | sim           |

## Limpeza

```bash
npm run clean   # remove dist/ e release/
```
