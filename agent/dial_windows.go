//go:build windows

package main

import (
	"context"
	"net"

	"github.com/Microsoft/go-winio"
)

const dockerPipe = `\\.\pipe\docker_engine`

func dialDocker(ctx context.Context) (net.Conn, error) { return winio.DialPipeContext(ctx, dockerPipe) }

func dockerHostEnv() string { return "" }
