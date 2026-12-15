# Changelog

Formato baseado em [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/). Versionamento semântico.

## [0.1.0] - 2026-12-14

### Adicionado

- Núcleo de volume fragmentado com planejamento por cota livre e margem de segurança.
- Upload e download em streaming com verificação SHA-256 por pedaço e por arquivo.
- Provedor Google Drive com OAuth PKCE e cofre local AES-256-GCM.
- Provedor local para demonstração e testes (`CLOUDHD_DEMO=1`).
- Servidor WebDAV interno com Range, PROPFIND, PUT, MKCOL, MOVE e LOCK.
- Montagem real via rclone (WinFsp e fuse3), com instalador verificado.
- Painel local, API Fastify, SSE e janela flutuante de progresso.
- Bandeja Electron com menu, autostart e abertura do painel.
- Empacotamento para Linux (AppImage, deb, tar.gz) e Windows (NSIS, portable).
- Workflows de CI e release multiplataforma.
- Documentação de arquitetura, build e diagnóstico.
