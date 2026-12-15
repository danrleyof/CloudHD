# Segurança

## Reportar

Não abra issue pública para vulnerabilidades. Abra um aviso privado em https://github.com/danrleyof/CloudHD/security/advisories/new com:

- versão e sistema operacional;
- passos para reproduzir;
- impacto esperado;
- prova de conceito, se houver.

Resposta inicial em até 5 dias úteis. Corrigimos e publicamos um aviso após a correção.

## Modelo de ameaça

O CloudHD roda na máquina do usuário e fala com serviços locais:

- API do painel em `127.0.0.1:1997`.
- WebDAV em `127.0.0.1:1998`.
- rclone como processo filho.

O limite de confiança é o usuário do sistema operacional. Qualquer processo rodando como o mesmo usuário pode ler o banco, a chave e os tokens. Isso é intencional: não há elevação de privilégio nem serviço de sistema.

## Proteções implementadas

- Bind exclusivo em loopback.
- `X-CloudHD: 1` e validação de origem em mutações da API.
- Basic auth aleatória por instalação no WebDAV.
- Tokens e segredos em AES-256-GCM; chave com permissão `0600`.
- Nenhum shell: apenas `execFile`/`spawn` com argumentos.
- Download do rclone verificado por SHA-256 contra o arquivo oficial.
- Uploads e downloads com verificação SHA-256 de pedaço e de arquivo.
- CSP nas páginas do painel e do overlay.

## Fora de escopo

- Ataques com acesso root/Administrador.
- Modificação do binário do rclone ou do próprio CloudHD.
- Compartilhamento do volume montado com outros usuários.
- Contas Google comprometidas.

## Dependências

O projeto fixa versões no `package-lock.json`. O Dependabot abre atualizações semanais; mudanças de dependência de runtime exigem revisão manual.
