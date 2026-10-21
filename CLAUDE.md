# GTO Studio — contexto para novas sessões

Site gratuito de estudo de poker (estilo GTO Wizard) para um jogador da família do dono do repo: torneio e cash, ao vivo e online, no PC e no celular. Detalhes técnicos e de compilação: [README.md](README.md).

## Regras do dono (valem sempre)

- **Responder sempre em português (pt-BR).** Termos de poker em inglês (Check, Bet, Range, EV…), como na interface. Commits e comentários também em português.
- **Nada de estimativa apresentada como resultado.** Números de estratégia vêm do solver. O que for aproximado tem que estar escrito como aproximado na tela.
- **GTO Wizard é só referência de disposição** (onde fica cada coisa, como as telas se organizam). Não copiar código, textos, marca ou identidade visual, nem reproduzir dados pessoais vistos lá.
- **Nada de ajuda em tempo real durante o jogo** (ex.: ler cartas pela câmera). Usar ferramenta durante a partida é proibido; o site é só para estudo.
- **Segredos:** nunca mostrar tokens, senhas ou chaves no chat, nem para o dono. Supabase: só a chave publicável vai no código; a chave secreta e a senha do banco nunca.
- **Tudo roda na nuvem:** builds, solves e publicação são feitos pelo GitHub Actions; o app roda no navegador. Não depender de nenhuma máquina local.
- Pedir confirmação antes de ações irreversíveis ou externas. Mostrar resultado com prova (CI, site no ar), não suposição.

## Onde vive

- Código: este repo (`main`). Push em `main` publica o site.
- Site: Hugging Face Static Space `bryansennaprog/gto-studio` → https://bryansennaprog-gto-studio.static.hf.space (secret `HF_TOKEN` no repo).
- Sincronização celular/PC: Supabase (histórico, drills, favoritos), sem login, por código.

## Workflows

- `.github/workflows/publicar.yml`: testes, Biblioteca, build WASM e publicação.
  - **push:** só usa os spots já em cache (rápido).
  - **schedule** (06, 14 e 22 UTC) e **workflow_dispatch:** calculam os spots que faltam (prazo de ~5 h por janela, cash primeiro).
  - Spots em cache; recalcula uma situação quando os ranges mudam (fingerprint) ou quando ela está em `refresh` no `deploy/library/spots.json`.
- `.github/workflows/preflop.yml`: solver pré-flop de cash 6-max 100bb em ciclos (plano → 20 máquinas medem o EV pós-flop → junta). Cada ciclo dispara o próximo; o último dispara a publicação. Estado no cache `preflop-estado-*`.
- Depois de rodar o pré-flop: `node deploy/preflop/presets.mjs <preflop.json>` gera as situações de cash (até 20 ou 90% das mãos que chegam ao flop) em `static/index.html` (blocos `// <cash>` e `// <cash-mesas>`) e em `spots.json`. Commitar os dois.

## Mapa rápido

- `static/index.html`: o app inteiro (HTML, CSS e JS num arquivo, fim de linha CRLF). Abas: Início, Estudar (pré-flop e pós-flop na mesma tela), Treinar, Analisar (histórico do GGPoker/PokerStars), Biblioteca, Resolver, Push/fold, Calculadoras.
- `src/`: motor em Rust (postflop-solver, 2 jogadores). Binários: `library` (Biblioteca), `preflop_ev` (medição do pré-flop), `equity_table` (equity exata 169×169).
- `deploy/preflop/`: `solve.mjs` (CFR+ de 6 jogadores), `ev.mjs` (plano e junção dos ciclos), `presets.mjs`.
- `deploy/library/spots.json`: situações e flops da Biblioteca.

## Estado em 2026-10-21

- **Pré-flop de cash** (6-max, 100bb, sem rake): 8 ciclos. Variação entre ciclos de 3,3% (limite da amostragem de 20 flops por linha); 0,3% das mãos ainda no modelo aproximado.
- **Biblioteca:** 4.135 spots. Cash: 20 situações × 186 flops (85% das mãos que chegam ao flop). Torneio: 16 situações × 25 flops.
- **Telas** já reorganizadas no padrão do Wizard.

## Próximos passos (na ordem combinada)

1. Refazer o teste do "flop parecido" com os 186 flops (quanto erra quando o flop exato não está na Biblioteca).
2. **Pré-flop de torneio pelo solver** (15–60bb, ante). Hoje os ranges de torneio são aproximados de referência: é o único lugar com estimativa.
3. Torneio com 186 flops por situação.
4. Protótipo multiway (3 jogadores); o motor atual só faz 2.
5. Em segundo plano: completar os 1.755 flops diferentes, dos mais comuns para os raros.
