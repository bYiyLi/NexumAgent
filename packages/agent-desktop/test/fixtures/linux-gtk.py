import gi

gi.require_version("Gtk", "3.0")
from gi.repository import GLib, Gtk

GLib.set_prgname("nexum-desktop-fixture")
GLib.set_application_name("Nexum Desktop Fixture")
window = Gtk.Window(title="Nexum Desktop Fixture")
window.set_default_size(360, 180)
window.connect("destroy", Gtk.main_quit)

box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)
box.set_border_width(18)
window.add(box)
button = Gtk.Button(label="Run fixture action")
label = Gtk.Label(label="Fixture ready")
box.pack_start(button, False, False, 0)
box.pack_start(label, False, False, 0)
button.connect("clicked", lambda _widget: label.set_text("Fixture action verified"))

window.show_all()
Gtk.main()
