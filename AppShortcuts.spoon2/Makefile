.PHONY: build
build: arrow-remap

arrow-remap: arrow-remap.c
	xcrun clang -O2 -Wall -Wextra -framework ApplicationServices $< -o $@
