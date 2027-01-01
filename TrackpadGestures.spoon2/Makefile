.PHONY: build
build: trackpad

trackpad: trackpad.c
	xcrun clang -O2 -Wall -Wextra -framework ApplicationServices $< -o $@
