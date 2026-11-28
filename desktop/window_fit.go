package main

import (
	"runtime"

	"github.com/wailsapp/wails/v3/pkg/application"
)

const (
	desktopWindowWidth  = 400
	desktopWindowHeight = 680
	desktopWindowMargin = 16
)

func minWindowWidth() int {
	if runtime.GOOS == "windows" {
		return 0
	}
	return desktopWindowWidth
}
func minWindowHeight() int {
	if runtime.GOOS == "windows" {
		return 0
	}
	return desktopWindowHeight
}

// Both the Wails work area and window bounds are in logical DIP coordinates.
// Wails alone converts the requested DIP rectangle to physical pixels.
func desktopFitSize(width, height int) (int, int) {
	if width <= 0 || height <= 0 {
		return desktopWindowWidth, desktopWindowHeight
	}
	return min(desktopWindowWidth, max(1, width-desktopWindowMargin)),
		min(desktopWindowHeight, max(1, height-desktopWindowMargin))
}

func desktopFitBounds(area, current application.Rect) application.Rect {
	if area.Width <= 0 || area.Height <= 0 || current.Width <= 0 || current.Height <= 0 {
		return current
	}
	width, height := desktopFitSize(area.Width, area.Height)
	return application.Rect{
		X:     max(area.X, min(current.X, area.X+area.Width-width)),
		Y:     max(area.Y, min(current.Y, area.Y+area.Height-height)),
		Width: width, Height: height,
	}
}

func fitDesktopWindow(w *application.WebviewWindow) {
	if w == nil || w.IsMinimised() {
		return
	}
	screen, err := w.GetScreen()
	if err != nil || screen == nil {
		return
	}
	current := w.Bounds()
	next := desktopFitBounds(screen.WorkArea, current)
	if next != current {
		// Apply position and size together. Two independent conversions can
		// choose different monitors when a window crosses a mixed-DPI boundary.
		w.SetBounds(next)
	}
}
