# dsh-plugins

Плагины для [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): исправления русского перевода интерфейса, трекер расхода, обновление списков моделей OpenCode Go и OpenRouter (только бесплатные), бесплатный веб-поиск без ключей, а также пресеты агента — оркестратор субагентов и независимый проверяющий.

| Плагин | Версия | Что делает |
|---|---|---|
| `dsh-locale-ru/` | 1.3.0 | Отдельный язык «Русский исправленный»: полные словари + 30 фиксов, fallback на официальный |
| `opencode-go-usage/` | 0.3.0 | Пилюля расхода подписки OpenCode Go под полем ввода (5 часов, неделя, месяц) |
| [`opencode-live-models/`](./opencode-live-models/INSTALL.md) | 1.0.0 | Синхронизация списка моделей OpenCode Go с живым каталогом шлюза |
| [`openrouter-free-models/`](./openrouter-free-models/INSTALL.md) | 1.0.0 | Только бесплатные модели OpenRouter: живой каталог, платное скрыто, уровни рассуждений из метаданных модели |
| `dsh-free-web-search/` | 1.1.0 | Веб-поиск без ключей (7 запасных бэкендов) и fetch-провайдер |
| [`agent-presets/orchestrator/`](./agent-presets/orchestrator) | 1.1.0 | Режим «Оркестратор»: Team Lead делит задачу между субагентами и принимает результат независимыми проверками; сам правит только новые файлы |
| [`agent-presets/verifier/`](./agent-presets/verifier) | 1.0.0 | Режим «Проверяющий»: аудит изменений без права записи, вердикт PASS/FAIL с находками `file:line` |

Лицензия — MIT (см. [LICENSE](./LICENSE)).

## Установка

### Вариант 1. С локального диска

Plugins → **Add plugin** → вставить абсолютный путь к папке плагина, например:

```
F:\Programing\Utils\dsh-plugins\dsh-locale-ru
```

То же через CLI: `dsh plugin add F:\Programing\Utils\dsh-plugins\dsh-locale-ru`.

### Вариант 2. Напрямую из GitHub

Plugins → **Add plugin → Install a third-party plugin** → вставить спеку из таблицы (копипаста, ник уже подставлен):

<!-- install-specs:start -->
| Плагин | Версия | Спека (ветка `main`) | Пин на тег |
|---|---|---|---|
| `agent-presets/orchestrator/` | 1.1.0 | `git+https://github.com/krnzhnr/dsh-plugins.git#main&path:/agent-presets/orchestrator` | — |
| `agent-presets/verifier/` | 1.0.0 | `git+https://github.com/krnzhnr/dsh-plugins.git#main&path:/agent-presets/verifier` | — |
| `dsh-free-web-search/` | 1.1.0 | `git+https://github.com/krnzhnr/dsh-plugins.git#main&path:/dsh-free-web-search` | — |
| `dsh-locale-ru/` | 1.3.0 | `git+https://github.com/krnzhnr/dsh-plugins.git#main&path:/dsh-locale-ru` | — |
| `opencode-go-usage/` | 0.3.0 | `git+https://github.com/krnzhnr/dsh-plugins.git#main&path:/opencode-go-usage` | — |
| `opencode-live-models/` | 1.0.0 | `git+https://github.com/krnzhnr/dsh-plugins.git#main&path:/opencode-live-models` | `git+https://github.com/krnzhnr/dsh-plugins.git#opencode-live-models/v1.0.0&path:/opencode-live-models` |
| `openrouter-free-models/` | 1.0.0 | `git+https://github.com/krnzhnr/dsh-plugins.git#main&path:/openrouter-free-models` | `git+https://github.com/krnzhnr/dsh-plugins.git#openrouter-free-models/v1.0.0&path:/openrouter-free-models` |
<!-- install-specs:end -->

Спеки выше — для `github.com/krnzhnr`. Под чужой форк таблица пересоберётся сама при пуше в `main` (воркфлоу `install-specs`), вручную — так:

```
node tools/install-specs.cjs <ник> [--ref ветка] --write-readme
```

Для воспроизводимости вместо `main` лучше указать пин на тег (правая колонка; тег должен существовать в репо — скрипт сам проверяет `git tag`). Нужны git в PATH и доступ к github.com.

### После установки

- Модели OpenCode Go: настройте ключ `OPENCODE_GO_API_KEY` и перезапустите Harness. [Инструкция](./opencode-live-models/INSTALL.md)
- Бесплатные модели OpenRouter: настройте ключ `OPENROUTER_API_KEY` — список и уровни рассуждений подтянутся сами, первая синхронизация через ~6 секунд. [Инструкция](./openrouter-free-models/INSTALL.md)
- Исправления перевода применяются сами (перечитать страницу: `Ctrl+Shift+R`).
- Пресеты агента: «Оркестратор» и «Проверяющий» появятся в списке режимов новой сессии. Для полной схемы ставьте оба — оркестратор запускает проверяющего через `agent_preset=verifier`. Подробности и настройка лимитов в [agent-presets/README.md](./agent-presets/README.md).

### Обновление

Автообновлений нет: новая версия ставится как удаление + установка заново (Plugins → выключить/удалить → Add plugin с новой спекой). Перед переустановкой изменённого бандла DSH сам требует `remove` — это нормально.

## Разработка

- Каждый плагин — обычный npm-пакет: `package.json` (`dsh.bundle.patch`, `dsh.client`), `cordis.patch.yml`, `index.js` (Host), `client.js` (Web UI, опционально), `locale/*.json`, `icon.svg`.
- Пресеты агента (`agent-presets/`) — такой же бандл, но без кода: только `package.json` и `cordis.patch.yml` с декларациями `@deepseek-ai/dsh-agent-preset`. Генератор install-спек видит и вложенные папки-бандлы.
- Правки в установленном бандле подхватываются через HMR; замена файлов пакета целиком иногда требует перезапуска страницы.
- Правило версий: содержимое изменилось → версия в `package.json` вверх (иначе установщик откажет: «already-installed»).
- Тег релиза: `<имя-плагина>/v<версия>`, например `dsh-locale-ru/v1.0.4`.
