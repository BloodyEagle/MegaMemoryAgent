Сначала обнови глобальный CLI до `2.17.0`:

```sh
npm i -g @bloodyeagle/megamemory@latest
```

### 1. Включение в новом проекте (одной командой)

В корне git-репозитория:

```sh
# Настроить .gitignore, .gitattributes, первый shared.db и сразу включить save + merge + push:
megamemory sync init --hooks

# Либо только коммит (pre-commit) и слияние (post-merge/post-rewrite/post-checkout), без блокирующего pre-push:
megamemory sync init --hooks save,merge
```

Затем один раз закоммить настроенные файлы:

```sh
git add .gitignore .gitattributes .megamemory/shared.db
git commit -m "chore: init megamemory sync"
```

### 2. Если `sync init` уже делался (или нужен ручной старт)

По умолчанию `megamemory sync init` без `--hooks` хуки **не включает**. Включать/выключать их можно в любой момент отдельно для каждого проекта:

```sh
# Включить все 3 хука синхронизации (save + merge + push):
megamemory hooks enable sync

# Или выборочно:
megamemory hooks enable save,merge          # авто-коммит shared.db + авто-pull при merge/rebase/checkout
megamemory hooks enable push                # гейт pre-push (не даст запушить несохранённую базу)
megamemory hooks enable commit-msg          # гейт строки "memory:" в сообщении коммита
megamemory hooks enable all                 # все 4 (save, merge, push, commit-msg)
```

### 3. Отключение и проверка состояния

```sh
megamemory hooks status                     # состояние всех групп, конфига и запечённых путей
megamemory hooks disable save,merge         # отключить выбранные
megamemory hooks disable sync               # отключить все sync-хуки (save, merge, push)
megamemory hooks disable all                # отключить вообще все хуки MegaMemory в проекте
```

Настройки хранятся локально в gitignored-файле `.megamemory/megamemory.config.json` — включение хуков в одном проекте не влияет на другие проекты и не навязывается коллегам через git.

### 4. В монорепозитории (несколько баз в одном git-репо)

Указывай подпроект через `--db` или запускай команду из его каталога (`--repo packages/api`):

```sh
megamemory sync init --db packages/api/.megamemory/knowledge.db --hooks save,merge
megamemory hooks enable push --db packages/api/.megamemory/knowledge.db
megamemory hooks disable save --db packages/web/.megamemory/knowledge.db
```

### 5. На машине коллеги (после `git clone`)

После клонирования хуки у коллеги тоже **отключены по умолчанию**:
- для ручного режима достаточно `megamemory sync pull`;
- чтобы включить авто-хуки локально у себя — `megamemory sync init --hooks` (или `--hooks save,merge`).
