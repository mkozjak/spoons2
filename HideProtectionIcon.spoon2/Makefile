.PHONY: build test

build: hide-protection-icon

hide-protection-icon: helper.c
	xcrun clang -O2 -Wall -Wextra -framework CoreFoundation $< -o $@

# Node tests (init.test.js + helper.test.js, which compiles helper.c
# against tests/cf-shim.c). Run on the Mac or in CI with Node + a C compiler.
test:
	node --test tests/init.test.js tests/helper.test.js
