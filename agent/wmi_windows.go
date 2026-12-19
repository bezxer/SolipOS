//go:build windows

package main

import "github.com/yusufpapurcu/wmi"

func wmiQuery(q string, dst any) error { return wmi.Query(q, dst) }
