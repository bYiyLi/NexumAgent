package main

import (
	"github.com/wailsapp/wails/v3/pkg/application"
)

const desktopWindowMargin = 16

type desktopWindowGeometry struct {
	width, height       int
	minWidth, minHeight int
}

// Preferred sizes are DIP, not physical pixels. The shared WebView UI keeps
// its existing font and layout scale. Windows may shrink to its work area.
func desktopWindowDimensions(platform string) desktopWindowGeometry {
	if platform == "windows" {
		return desktopWindowGeometry{width: 440, height: 740}
	}
	return desktopWindowGeometry{width: 400, height: 680, minWidth: 400, minHeight: 680}
}

// Both the Wails work area and window bounds are in logical DIP coordinates.
// Wails alone converts the requested DIP rectangle to physical pixels.
func desktopFitSize(width, height int) (int, int) {
	preferred := desktopWindowDimensions("windows")
	if width <= 0 || height <= 0 {
		return preferred.width, preferred.height
	}
	return min(preferred.width, max(1, width-desktopWindowMargin)),
		min(preferred.height, max(1, height-desktopWindowMargin))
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
