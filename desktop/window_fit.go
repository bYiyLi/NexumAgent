package main

import (
	"github.com/wailsapp/wails/v3/pkg/application"
	"runtime"
)

func minWindowWidth() int {
	if runtime.GOOS == "windows" {
		return 0
	}
	return 400
}
func minWindowHeight() int {
	if runtime.GOOS == "windows" {
		return 0
	}
	return 680
}

// Wails Screen.WorkArea uses logical (DIP) coordinates, excluding taskbar.
// Do not multiply by ScaleFactor again. Preserve the preferred window size.
func desktopFitSize(width, height int) (int, int) {
	if width <= 0 || height <= 0 {
		return 400, 680
	}
	return min(400, max(1, width-16)), min(680, max(1, height-16))
}
func fitDesktopWindow(w *application.WebviewWindow) {
	if w == nil || w.IsMinimised() {
		return
	}
	screen, err := w.GetScreen()
	if err != nil || screen == nil || screen.WorkArea.Width <= 0 || screen.WorkArea.Height <= 0 {
		return
	}
	area := screen.WorkArea
	width, height := desktopFitSize(area.Width, area.Height)
	cw, ch := w.Size()
	if cw != width || ch != height {
		w.SetSize(width, height)
	}
	x, y := w.Position()
	nx := max(area.X, min(x, area.X+area.Width-width))
	ny := max(area.Y, min(y, area.Y+area.Height-height))
	if nx != x || ny != y {
		w.SetPosition(nx, ny)
	}
}
