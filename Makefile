UUID=codex-meter@slobbe.github.io
VERSION=$(shell node -p "require('./package.json').version")
GETTEXT_DOMAIN=$(UUID)
POT=po/$(GETTEXT_DOMAIN).pot
PO_FILES=$(wildcard po/*.po)
DEV=0
ZIP=$(UUID)-$(if $(filter 1,$(DEV)),dev,v$(VERSION)).zip

.DEFAULT_GOAL := help
.PHONY: help check check-js check-gjs check-preferences check-schemas check-translations update-pot prepare pack install reload clean

help:
	@printf '%s\n' \
		'Pipeline commands:' \
		'  make check                   Run headless checks and tests' \
		'  make check-preferences       Run native preferences tests (requires a GTK display)' \
		'  make update-pot              Regenerate the Gettext template' \
		'  make pack                    Build a release-format zip (does not publish)' \
		'' \
		'Local development commands:' \
		'  make install                 Build and install a local development build' \
		'  make clean                   Remove the current release zip and local development zip' \
		'  make reload                  Disable, rebuild, reinstall, enable, and clean' \
		'  make prepare VERSION=x.y.z   Set the version and start an unreleased changelog section' \
		'' \
		'Install GNU Gettext to build the extension and validate translations.' \
		'Generate the de_DE.UTF-8, es_ES.UTF-8, and ru_RU.UTF-8 locales to run the translation smoke tests.' \
		'Run npm ci first to install development dependencies.' \
		'After installing or reloading, log out and back in if changes do not appear.'

check: check-js check-gjs check-schemas check-translations

check-js:
	npm run check
	npm test

check-gjs:
	GSETTINGS_BACKEND=memory gjs -m test/gjs-smoke.test.js
	gjs -m test/history-io.gjs.js
	gjs -m test/history-budget.gjs.js
	gjs -m test/credentials-storage.gjs.js
	gjs -m test/lifecycle.gjs.js
	gjs -m test/monitor.gjs.js

check-preferences:
	@set -eu; \
	stage=$$(mktemp -d); \
	trap 'rm -rf "$$stage"' EXIT HUP INT TERM; \
	mkdir -p "$$stage/cache" "$$stage/state" "$$stage/schemas"; \
	cp src/schemas/*.gschema.xml "$$stage/schemas/"; \
	glib-compile-schemas --strict "$$stage/schemas"; \
	LC_ALL=C LANGUAGE= GSETTINGS_BACKEND=memory \
		GSETTINGS_SCHEMA_DIR="$$stage/schemas" \
		XDG_CACHE_HOME="$$stage/cache" XDG_STATE_HOME="$$stage/state" \
		gjs -m test/preferences-cache.gjs.js

check-schemas:
	glib-compile-schemas --strict --dry-run src/schemas

check-translations:
	@set -eu; \
	stage=$$(mktemp -d); \
	trap 'rm -rf "$$stage"' EXIT HUP INT TERM; \
	$(call compile-translations,$$stage); \
	for catalog in $(PO_FILES); do \
		msgcmp "$$catalog" "$(POT)"; \
	done; \
	LC_ALL=C LANGUAGE= gjs -m test/translations.gjs.js "$$stage/locale" en; \
	LC_ALL=ru_RU.UTF-8 LANGUAGE= gjs -m test/translations.gjs.js "$$stage/locale" ru; \
		LC_ALL=de_DE.UTF-8 LANGUAGE= gjs -m test/translations.gjs.js "$$stage/locale" de; \
		LC_ALL=es_ES.UTF-8 LANGUAGE= gjs -m test/translations.gjs.js "$$stage/locale" es

define compile-translations
for catalog in $(PO_FILES); do \
	lang=$${catalog##*/}; \
	locale_dir="$(1)/locale/$${lang%.po}/LC_MESSAGES"; \
	mkdir -p "$$locale_dir"; \
	msgfmt --check -o "$$locale_dir/$(GETTEXT_DOMAIN).mo" "$$catalog"; \
done
endef

update-pot:
	xgettext --from-code=UTF-8 --language=JavaScript --keyword=_ --keyword=N_ --keyword=n_:1,2 \
		--package-name="Codex Meter" --copyright-holder="Codex Meter contributors" \
		--add-comments=Translators: --sort-by-file --output="$(POT)" $$(find src -name '*.js' | sort)
	node po/extract-data.mjs | xgettext --join-existing --from-code=UTF-8 --language=JavaScript \
		--keyword=_ --output="$(POT)" -

prepare:
	@if [ "$(origin VERSION)" != "command line" ]; then echo "Usage: make prepare VERSION=x.y.z"; exit 1; fi
	@printf '%s\n' '$(VERSION)' | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$$' || { echo 'Error: VERSION must be in x.y.z format.' >&2; exit 1; }
	@set -eu; \
	release_tags=$$(git --no-pager tag --list --sort=-version:refname); \
	latest_tag=$$(printf '%s\n' "$$release_tags" | grep -E '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$$' | sed -n '1p'); \
	if [ -n "$$latest_tag" ]; then \
		if [ "$$latest_tag" = "v$(VERSION)" ] || ! printf '%s\n' "$$latest_tag" 'v$(VERSION)' | sort -V -C; then \
			echo "Error: Version v$(VERSION) must be higher than the latest release tag $$latest_tag." >&2; exit 1; \
		fi; \
	fi
	@npm version $(VERSION) --no-git-tag-version --allow-same-version >/dev/null
	@sed -i 's/"version-name": "[^"]*"/"version-name": "$(VERSION)"/' src/metadata.json
	@bash scripts/changelog.sh prepare
	@echo "Version set to $(VERSION)."


pack:
	@set -eu; \
	stage=$$(mktemp -d); \
	trap 'rm -rf "$$stage"' EXIT HUP INT TERM; \
	cp -R src/. "$$stage/"; \
	cp LICENSE "$$stage/"; \
	if [ -n "$${RELEASE_NOTES_FILE:-}" ]; then \
		printf '## v%s\n\n' "$(VERSION)"; \
		cat "$$RELEASE_NOTES_FILE"; \
	else \
		bash scripts/changelog.sh latest; \
	fi > "$$stage/WHATS_NEW.md"; \
	$(call compile-translations,$$stage); \
	build_version="$(VERSION)"; \
	if [ "$(DEV)" = "1" ]; then \
		build_version=$$(git --no-pager rev-parse --short HEAD); \
		git_status=$$(git --no-pager --no-optional-locks status --porcelain); \
		if [ -n "$$git_status" ]; then build_version="$$build_version-modified"; fi; \
		build_version="$(VERSION)-$$build_version"; \
	fi; \
	sed -i "s/\"version-name\": \"[^\"]*\"/\"version-name\": \"$$build_version\"/" "$$stage/metadata.json"; \
	rm -f "$(ZIP)"; \
	(cd "$$stage" && zip "$(CURDIR)/$(ZIP)" -9r . -x '*.compiled')

install: DEV=1
install: pack
	gnome-extensions install --force $(ZIP)

reload:
	gnome-extensions disable $(UUID)
	$(MAKE) install
	gnome-extensions enable $(UUID)
	$(MAKE) clean

clean:
	@rm -f $(UUID)-v$(VERSION).zip $(UUID)-dev.zip
