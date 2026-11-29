package main

import (
	"testing"

	"github.com/wailsapp/wails/v3/pkg/application"
)

func TestDesktopWindowDimensions(t *testing.T) {
	for _, c := range []struct {
		platform string
		want     desktopWindowGeometry
	}{
		{"darwin", desktopWindowGeometry{width: 400, height: 680, minWidth: 400, minHeight: 680}},
		{"windows", desktopWindowGeometry{width: 440, height: 740}},
	} {
		if got := desktopWindowDimensions(c.platform); got != c.want {
			t.Fatalf("%s: got %+v, want %+v", c.platform, got, c.want)
		}
	}
}

func TestDesktopFitSize(t *testing.T) {
	for _, c := range []struct{ w, h, x, y int }{{1920, 1040, 440, 740}, {960, 520, 440, 504}, {1280, 690, 440, 674}, {320, 400, 304, 384}, {420, 900, 404, 740}, {0, 0, 440, 740}} {
		w, h := desktopFitSize(c.w, c.h)
		if w != c.x || h != c.y {
			t.Errorf("%dx%d: %dx%d", c.w, c.h, w, h)
		}
	}
}

func TestDesktopFitBoundsMixedDPI(t *testing.T) {
	// Wails supplies logical work areas: the same 1920x1040 physical work
	// area at 100%, 125%, 150% and 200%. Never divide by the scale again.
	for _, c := range []struct {
		scale  string
		area   application.Rect
		height int
	}{
		{"100%", application.Rect{X: 0, Y: 0, Width: 1920, Height: 1040}, 740},
		{"125%", application.Rect{X: 1920, Y: 0, Width: 1536, Height: 832}, 740},
		{"150%", application.Rect{X: -1280, Y: 0, Width: 1280, Height: 694}, 678},
		{"200%", application.Rect{X: -960, Y: -520, Width: 960, Height: 520}, 504},
	} {
		t.Run(c.scale, func(t *testing.T) {
			current := application.Rect{X: c.area.X + c.area.Width - 10, Y: c.area.Y + c.area.Height - 10, Width: 440, Height: 740}
			got := desktopFitBounds(c.area, current)
			want := application.Rect{X: c.area.X + c.area.Width - 440, Y: c.area.Y + c.area.Height - c.height, Width: 440, Height: c.height}
			if got != want {
				t.Fatalf("got %+v, want %+v", got, want)
			}
			if desktopFitBounds(c.area, got) != got {
				t.Fatal("fit must be idempotent")
			}
		})
	}
	current := application.Rect{X: 20, Y: 40, Width: 320, Height: 504}
	if got := desktopFitBounds(application.Rect{Width: 1920, Height: 1040}, current); got.Width != 440 || got.Height != 740 {
		t.Fatalf("did not restore preferred size: %+v", got)
	}
	if got := desktopFitBounds(application.Rect{}, current); got != current {
		t.Fatal("unavailable screen must not change bounds")
	}
}
