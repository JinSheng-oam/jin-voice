//go:build bundled

package main

import "embed"

//go:embed all:public migrations/*/migration.sql
var bundled embed.FS

func init() { assets = bundled }
