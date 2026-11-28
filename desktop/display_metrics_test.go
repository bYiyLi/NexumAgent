package main

import (
	"math"
	"testing"
)

func TestDisplayMetricsValidation(t *testing.T) {
	good := DisplayMetrics{WindowWidth: 400, WindowHeight: 680, WorkWidth: 1536, WorkHeight: 832, ViewportWidth: 400, ViewportHeight: 680, DevicePixelRatio: 1.25, MonitorScale: 1.25, PageZoom: 1, BodyFontSize: 13}
	if !good.valid() {
		t.Fatal("valid display observation rejected")
	}
	for _, bad := range []DisplayMetrics{
		{},
		func() DisplayMetrics { m := good; m.PageZoom = -1; return m }(),
		func() DisplayMetrics { m := good; m.DevicePixelRatio = math.Inf(1); return m }(),
		func() DisplayMetrics { m := good; m.BodyFontSize = math.NaN(); return m }(),
		func() DisplayMetrics { m := good; m.ViewportWidth = 32769; return m }(),
	} {
		if bad.valid() {
			t.Fatalf("invalid observation accepted: %+v", bad)
		}
	}
}
