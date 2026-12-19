//go:build !windows

package main

import "os"

func selfRemove(purge bool) {
	if purge {
		os.RemoveAll(configDir())
	}
	removeService()
	os.Exit(0)
}
