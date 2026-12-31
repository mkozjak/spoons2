.PHONY: build
build: trackpad

trackpad: trackpad.c
	xcrun clang -O2 -Wall -Wextra -x objective-c -fblocks -framework AppKit -framework ApplicationServices $< -o $@
