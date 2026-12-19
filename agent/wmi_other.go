//go:build !windows

package main

import "errors"

func wmiQuery(string, any) error { return errors.New("wmi") }
