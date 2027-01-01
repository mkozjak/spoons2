CARGO ?= cargo
APP := NoLive.app/Contents

.PHONY: build test native-test

build:
	test "$$(uname -s)" = Darwin
	$(CARGO) build --locked --release --manifest-path nolive/Cargo.toml --target-dir nolive/target
	mkdir -p $(APP)/MacOS
	cp nolive/Info.plist $(APP)/Info.plist
	cp nolive/target/release/nolive $(APP)/MacOS/nolive
	codesign --force --sign - NoLive.app

test:
	node --test tests/init.test.js

native-test:
	$(CARGO) test --locked --manifest-path nolive/Cargo.toml
