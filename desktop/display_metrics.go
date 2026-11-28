package main

import (
	"errors"
	"math"
	"time"
)

// DisplayMetrics is a diagnostic observation from the active WebView, not
// authority to change window size, scale, user settings or business state.
type DisplayMetrics struct {
	WindowWidth      int     `json:"windowWidth"`
	WindowHeight     int     `json:"windowHeight"`
	WorkWidth        int     `json:"workWidth"`
	WorkHeight       int     `json:"workHeight"`
	ViewportWidth    int     `json:"viewportWidth"`
	ViewportHeight   int     `json:"viewportHeight"`
	DevicePixelRatio float64 `json:"devicePixelRatio"`
	MonitorScale     float64 `json:"monitorScale"`
	PageZoom         float64 `json:"pageZoom"`
	BodyFontSize     float64 `json:"bodyFontSize"`
}

func (m DisplayMetrics) valid() bool {
	for _, n := range []int{m.WindowWidth, m.WindowHeight, m.WorkWidth, m.WorkHeight, m.ViewportWidth, m.ViewportHeight} {
		if n <= 0 || n > 32768 {
			return false
		}
	}
	for _, n := range []float64{m.DevicePixelRatio, m.MonitorScale, m.PageZoom} {
		if math.IsNaN(n) || math.IsInf(n, 0) || n < 0.1 || n > 16 {
			return false
		}
	}
	return m.BodyFontSize >= 1 && m.BodyFontSize <= 512
}

func (s *FoundationService) RecordDisplayMetrics(m DisplayMetrics) error {
	if err := s.requireReady(); err != nil {
		return err
	}
	if !m.valid() {
		return errors.New("invalid display metrics")
	}
	s.displayMu.Lock()
	defer s.displayMu.Unlock()
	now := time.Now()
	if m == s.lastDisplay || now.Sub(s.lastDisplayAt) < time.Second {
		return nil
	}
	s.lastDisplay, s.lastDisplayAt = m, now
	if s.logger != nil {
		s.logger.Info("desktop display metrics", "window_dip_width", m.WindowWidth, "window_dip_height", m.WindowHeight,
			"work_dip_width", m.WorkWidth, "work_dip_height", m.WorkHeight, "viewport_css_width", m.ViewportWidth, "viewport_css_height", m.ViewportHeight,
			"device_pixel_ratio", m.DevicePixelRatio, "monitor_scale", m.MonitorScale, "page_zoom", m.PageZoom, "body_font_css_px", m.BodyFontSize)
	}
	return nil
}
