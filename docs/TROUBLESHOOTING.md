# Diagnóstico

O painel tem uma aba de diagnóstico que verifica rclone, FUSE/WinFsp, contas e portas. Os logs ficam em:

| Plataforma | Diretório                     |
| ---------- | ----------------------------- |
| Windows    | `%APPDATA%\CloudHD\logs`      |
| Linux      | `~/.local/share/cloudhd/logs` |

O log do rclone é `rclone.log` no mesmo diretório. Para sobrescrever o diretório de dados:

```bash
CLOUDHD_DATA_DIR=/caminho/cloudhd
```

## O painel não abre

1. Verifique se a porta 1997 está livre.

```bash
ss -ltnp | grep 1997     # Linux
netstat -ano | findstr 1997  # Windows
```

2. Rode com outra porta:

```bash
CLOUDHD_PORT=2097 npm start
```

O WebDAV usa `porta + 1` por padrão.

3. Apague o `config.json` do diretório de dados se ele estiver corrompido. As contas serão perdidas junto com a chave local; reconecte-as.

## A montagem falha no Linux

- Confirme `/dev/fuse` e `fusermount3`:

```bash
ls -l /dev/fuse
fusermount3 --version
```

- Debian/Ubuntu: `sudo apt install fuse3`.
- Arch: `sudo pacman -S fuse3`.
- Se o ponto de montagem já estiver em uso:

```bash
fusermount3 -u ~/CloudHD
```

- AppImage sem `libfuse2`: use `--appimage-extract-and-run` ou instale `libfuse2`.

## A montagem falha no Windows

- Instale WinFsp e reinicie a sessão.
- Verifique se a letra configurada está livre. `auto` escolhe de `Z:` para baixo.
- O antivírus pode bloquear o rclone; adicione `%APPDATA%\CloudHD\bin\rclone.exe` à lista de exceções.
- Rode o CloudHD como o mesmo usuário que verá a unidade; unidades criadas em sessões de serviço não aparecem no Explorer.

## rclone não encontrado

No painel, Configurações → Montagem → Instalar rclone. O binário vai para `data/bin` e é verificado contra o SHA256SUMS oficial. Alternativamente:

```bash
npm run setup
```

ou defina um caminho próprio:

```bash
CLOUDHD_RCLONE=/usr/bin/rclone npm start
```

## OAuth do Google falha

- O redirect deve ser exatamente `http://127.0.0.1:1997/api/oauth/callback/google` (ajuste se mudou a porta).
- O app OAuth precisa ter a Drive API habilitada.
- Conta corporativa pode exigir aprovação do administrador para o escopo `drive.file`.
- Se o token expirar, use "Reconectar" na conta; não é necessário remover.

## Upload falha com espaço insuficiente

- Atualize as cotas no painel (o botão de atualizar contas).
- A margem de segurança padrão é 128 MiB por conta; reduza em Configurações se necessário.
- Pastas compartilhadas e arquivos fora do escopo `drive.file` não entram na cota visível.
- Verifique se há contas com status `token_expired` ou `error`.

## Arquivo baixa corrompido

O download verifica cada pedaço e o SHA-256 final. Se falhar:

1. Use "Verificar" no objeto; pedaços ausentes são listados.
2. Não apague o manifesto; ele permite recuperação manual.
3. Se um pedaço foi removido do Drive, o arquivo não pode ser reconstruído. O objeto fica marcado como corrompido.

## A janela de progresso não aparece

- Ela aparece apenas durante transferências ativas. Abra pelo menu da bandeja em "Progresso".
- No Linux, alguns ambientes não suportam janelas sempre no topo em Wayland; a janela ainda pode ser aberta no painel em `/overlay`.
- Se a bandeja não aparecer, instale a extensão AppIndicator do seu desktop.

## Resetar tudo

Feche o CloudHD e apague o diretório de dados. Isso remove contas, pedaços remotos não são apagados automaticamente.

```bash
# Linux
rm -rf ~/.local/share/cloudhd

# Windows (PowerShell)
Remove-Item -Recurse "$env:APPDATA\CloudHD"
```
