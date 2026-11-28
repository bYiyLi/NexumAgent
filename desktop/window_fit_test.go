package main

import "testing"

func TestDesktopFitSize(t *testing.T) {
	for _, c := range []struct{ w, h, x, y int }{{1920, 1040, 400, 680}, {960, 520, 400, 504}, {1280, 690, 400, 674}, {320, 400, 304, 384}, {0, 0, 400, 680}} {
		w, h := desktopFitSize(c.w, c.h)
		if w != c.x || h != c.y {
			t.Errorf("%dx%d: %dx%d", c.w, c.h, w, h)
		}
	}
}
