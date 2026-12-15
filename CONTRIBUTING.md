# Contribuição

## Ambiente

- Node.js 24+
- npm
- Linux: `fuse3`
- Windows: WinFsp (para testar montagem)

```bash
npm ci
npm run typecheck
npm run lint
npm test
```

## Estilo

- TypeScript estrito, ESM, imports com extensão `.js`.
- `snake_case` para funções e variáveis; `PascalCase` para tipos e classes.
- Sem `any` novo sem justificativa.
- Comentários apenas para decisões não óbvias, invariantes e riscos.
- UI e mensagens em português; identificadores e código em inglês.

## Testes

- Unitários em `tests/unit`, sem rede e sem portas fixas.
- Integração em `tests/integration`, usando `CLOUDHD_DEMO=1` e diretório temporário.
- Todo bug corrigido deve vir com um teste que falha antes da correção.
- Rode `npm test` antes de abrir PR.

## Commits

Mensagens curtas no imperativo, com escopo quando útil:

```
fix(webdav): preserve range offsets across chunks
feat(mount): add arm64 linux target
docs(build): document unsigned Windows artifacts
```

## Pull requests

- Descreva o problema e o comportamento esperado.
- Liste os comandos executados e o sistema testado.
- Inclua capturas apenas quando a mudança for visual.
- Não misture refatoração ampla com correção funcional.
- Atualize README/docs quando mudar comandos, portas, formato de dados ou empacotamento.

## Áreas sensíveis

Mudanças em `src/core/vault.ts`, `src/core/oauth.ts`, `src/server/webdav.ts` e `src/core/mount/rclone.ts` afetam segurança e integridade. Explique o modelo de ameaça e os casos de falha no PR.

## Licença

Ao contribuir, você concorda que sua contribuição é licenciada sob MIT, conforme [LICENSE](LICENSE).
