#!/usr/bin/env python3
"""Observe the private X11 session's native notification daemon and drive its tray protocol."""

import json
import os
import sys
from pathlib import Path

import dbus
import dbus.lowlevel
import dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib


WATCHER = "org.kde.StatusNotifierWatcher"
WATCHER_PATH = "/StatusNotifierWatcher"
ITEM = "org.kde.StatusNotifierItem"
MENU = "com.canonical.dbusmenu"
PROPERTIES = "org.freedesktop.DBus.Properties"
DAEMON = "org.freedesktop.DBus"
DAEMON_PATH = "/org/freedesktop/DBus"
NOTIFY = "org.freedesktop.Notifications"
NOTIFY_PATH = "/org/freedesktop/Notifications"


def daemon(bus):
    return dbus.Interface(bus.get_object(DAEMON, DAEMON_PATH), DAEMON)


class StatusNotifierHost(dbus.service.Object):
    """The session-side counterpart to the installed app's libayatana tray item."""

    def __init__(self, bus):
        self.name = dbus.service.BusName(WATCHER, bus, do_not_queue=True)
        super().__init__(self.name, WATCHER_PATH)
        self.items = set()

    @dbus.service.method(WATCHER, in_signature="s", sender_keyword="sender")
    def RegisterStatusNotifierItem(self, address, sender):
        item = sender + address if address.startswith("/") else address + "/StatusNotifierItem"
        self.items.add(item)
        self.StatusNotifierItemRegistered(item)

    @dbus.service.signal(WATCHER, signature="s")
    def StatusNotifierItemRegistered(self, address):
        pass

    @dbus.service.method(PROPERTIES, in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface):
        assert interface == WATCHER, interface
        return {
            "ProtocolVersion": dbus.Int32(0),
            "IsStatusNotifierHostRegistered": dbus.Boolean(True),
            "RegisteredStatusNotifierItems": dbus.Array(sorted(self.items), signature="s"),
        }

    @dbus.service.method(PROPERTIES, in_signature="ss", out_signature="v")
    def Get(self, interface, key):
        return self.GetAll(interface)[key]


def observe_notifications(bus, output, expected_body):
    monitor = dbus.SessionBus(private=True)
    monitor.set_exit_on_disconnect(False)
    bus_daemon = daemon(bus)
    pending = {}

    def capture(_connection, message):
        kind = message.get_type()
        if kind == dbus.lowlevel.MESSAGE_TYPE_METHOD_CALL:
            args = message.get_args_list(byte_arrays=True)
            if len(args) >= 5 and args[4] == expected_body:
                sender = message.get_sender()
                try:
                    pid = int(bus_daemon.GetConnectionUnixProcessID(sender, timeout=2))
                except dbus.DBusException as error:
                    if error.get_dbus_name() != DAEMON + ".Error.NameHasNoOwner":
                        raise
                    # notify-rust drops its temporary connection after the reply.
                    pid = None
                pending[(sender, message.get_serial())] = {
                    "pid": pid, "app": str(args[0]), "summary": str(args[3]), "body": str(args[4]),
                }
        elif kind in (dbus.lowlevel.MESSAGE_TYPE_METHOD_RETURN, dbus.lowlevel.MESSAGE_TYPE_ERROR):
            receipt = pending.pop((message.get_destination(), message.get_reply_serial()), None)
            if receipt is not None:
                values = message.get_args_list()
                receipt["id"] = int(values[0]) if kind == dbus.lowlevel.MESSAGE_TYPE_METHOD_RETURN and values else 0
                receipt["daemon"] = str(message.get_sender())
                with output.open("a", encoding="utf-8") as stream:
                    print(json.dumps(receipt), file=stream)

    monitor.add_message_filter(capture)
    monitor.call_blocking(DAEMON, DAEMON_PATH, DAEMON + ".Monitoring", "BecomeMonitor", "asu", (
        [f"type='method_call',interface='{NOTIFY}',member='Notify'", "type='method_return'", "type='error'"],
        dbus.UInt32(0),
    ), timeout=5)
    return monitor


def tray(bus, pid, label, click):
    watcher = dbus.Interface(bus.get_object(WATCHER, WATCHER_PATH), PROPERTIES)
    addresses = watcher.Get(WATCHER, "RegisteredStatusNotifierItems", timeout=2)
    bus_daemon = daemon(bus)
    for address in addresses:
        name, item_path = address.split("/", 1)
        try:
            owner = bus_daemon.GetNameOwner(name, timeout=2)
            if bus_daemon.GetConnectionUnixProcessID(owner, timeout=2) != pid:
                continue
            item = dbus.Interface(bus.get_object(owner, "/" + item_path), PROPERTIES)
            menu_path = item.Get(ITEM, "Menu", timeout=2)
            menu = dbus.Interface(bus.get_object(owner, menu_path), MENU)
            _, tree = menu.GetLayout(0, -1, ["label", "visible", "enabled"], timeout=2)
        except dbus.DBusException:
            continue
        for menu_id, properties, _children in tree[2]:
            if properties.get("label", "").replace("_", "") != label:
                continue
            assert properties.get("visible", True) and properties.get("enabled", True), (label, properties)
            if click:
                menu.Event(menu_id, "clicked", dbus.Int32(0, variant_level=1), dbus.UInt32(0), timeout=2)
            print(json.dumps({"label": label, "path": str(menu_path), "id": int(menu_id), "pid": pid}))
            return
    raise RuntimeError(f"Could not find {label!r} in the tray menu of PID {pid}")


def main():
    assert os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    assert os.environ.get("DISPLAY") and os.environ.get("DBUS_SESSION_BUS_ADDRESS")
    DBusGMainLoop(set_as_default=True)
    bus = dbus.SessionBus()
    operation, *args = sys.argv[1:]
    if operation == "watch":
        output, expected_body = args
        host = StatusNotifierHost(bus)
        monitor = None
        try:
            monitor = observe_notifications(bus, Path(output), expected_body)
        except dbus.DBusException as error:
            print(f"Notification monitor unavailable: {error}", file=sys.stderr, flush=True)
        print("READY", flush=True)
        GLib.MainLoop().run()
        del host, monitor
    elif operation == "notification-server":
        server = dbus.Interface(bus.get_object(NOTIFY, NOTIFY_PATH), NOTIFY)
        name, vendor, version, _spec = server.GetServerInformation(timeout=5)
        owner = daemon(bus).GetNameOwner(NOTIFY, timeout=2)
        print(json.dumps({"name": str(name), "vendor": str(vendor), "version": str(version), "owner": str(owner)}))
    elif operation in ("find-menu", "click-menu"):
        pid, label = args
        tray(bus, int(pid), label, operation == "click-menu")
    else:
        raise ValueError(f"Unknown desktop observer operation {operation!r}")


if __name__ == "__main__":
    main()
