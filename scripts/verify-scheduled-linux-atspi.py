#!/usr/bin/env python3
"""Drive the installed application's Home form in a private Linux test session."""

import ctypes
import json
import os
import re
import subprocess
import sys

import dbus
import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi, GLib


HOME_HEADING = "Chat & Work, Simple & Easy"
PLACEHOLDER = "Ask anything…"
CREATE = "Create and enable"
RETURN_KEYSYM = 0xFF0D  # X11 XK_Return


def children(node):
    return [child for i in range(node.get_child_count()) if (child := node.get_child_at_index(i))]


def states(node, *expected):
    current = node.get_state_set()
    return current is not None and all(current.contains(state) for state in expected)


def scoped_nodes(pid, title):
    applications = []
    observed_apps = []
    for app in children(Atspi.get_desktop(0)):
        try:
            app_pid = app.get_process_id()
            observed_apps.append((app_pid, app.get_name()))
            if app_pid == pid:
                applications.append(app)
        except GLib.Error:
            continue  # Applications can exit while the registry is being read.
    if len(applications) != 1:
        raise RuntimeError(f"Expected a unique accessible application for PID {pid}; observed apps: {observed_apps!r}")

    candidates = children(applications[0])
    windows = [node for node in candidates if node.get_role() in (Atspi.Role.FRAME, Atspi.Role.WINDOW)
               and node.get_name() == title]
    if len(windows) != 1:
        available = [(node.get_role_name(), node.get_name()) for node in candidates]
        raise RuntimeError(f"Expected a unique {title!r} accessible window for PID {pid}; observed: {available!r}")

    pending = list(reversed(children(windows[0])))
    nodes = []
    while pending:
        if len(nodes) >= 1200:
            raise RuntimeError("Accessible tree exceeded the Home verification limit")
        node = pending.pop()
        nodes.append(node)
        pending.extend(reversed(children(node)))
    return nodes


def describe_tree(nodes):
    entries = []
    informative_roles = (
        Atspi.Role.DOCUMENT_WEB, Atspi.Role.DOCUMENT_TEXT, Atspi.Role.ALERT,
        Atspi.Role.HEADING, Atspi.Role.ENTRY, Atspi.Role.TEXT, Atspi.Role.PARAGRAPH,
        Atspi.Role.STATIC, Atspi.Role.PUSH_BUTTON, Atspi.Role.STATUS_BAR,
    )
    for index, node in enumerate(nodes):
        try:
            role = node.get_role()
            if index >= 12 and role not in informative_roles:
                continue
            label = {
                "role": node.get_role_name(), "pid": node.get_process_id(), "name": node.get_name()[:140],
                "children": node.get_child_count(),
                "showing": states(node, Atspi.StateType.SHOWING),
                "enabled": states(node, Atspi.StateType.ENABLED),
                "editable": states(node, Atspi.StateType.EDITABLE),
            }
            attrs = node.get_attributes() or {}
            for key in ("tag", "placeholder-text"):
                if attrs.get(key):
                    label[key] = attrs[key][:140]
            if role in (Atspi.Role.HEADING, Atspi.Role.PARAGRAPH, Atspi.Role.STATIC, Atspi.Role.STATUS_BAR):
                text = node.get_text_iface()
                if text is not None:
                    label["text"] = text.get_text(0, min(text.get_character_count(), 140))
            entries.append(label)
        except GLib.Error as error:
            entries.append({"index": index, "error": str(error)[:140]})
        if len(entries) >= 52:
            break
    return {"descendants": len(nodes), "entries": entries}


def has_exact_text(node, label):
    if node.get_name() == label:
        return True
    if node.get_role() not in (Atspi.Role.HEADING, Atspi.Role.LABEL, Atspi.Role.PARAGRAPH, Atspi.Role.STATIC, Atspi.Role.TEXT):
        return False
    text = node.get_text_iface()
    return text is not None and text.get_text(0, -1) == label


def require_one(candidates, nodes, label):
    if len(candidates) != 1:
        observed = [(node.get_role_name(), node.get_name()) for node in nodes
                    if node.get_role() in (Atspi.Role.ENTRY, Atspi.Role.TEXT, Atspi.Role.PUSH_BUTTON, Atspi.Role.HEADING)]
        raise RuntimeError(f"Expected exactly one {label}; found {len(candidates)}; observed named roles: {observed[:40]!r}")
    return candidates[0]


def editor(nodes):
    candidates = [node for node in nodes if node.get_role() in (Atspi.Role.ENTRY, Atspi.Role.TEXT)
                  and states(node, Atspi.StateType.SHOWING, Atspi.StateType.EDITABLE, Atspi.StateType.ENABLED)
                  and node.get_editable_text_iface() is not None]
    named = [node for node in candidates
             if PLACEHOLDER in (node.get_name(), node.get_attributes().get("placeholder-text"))]
    if named:
        return require_one(named, nodes, f"visible editable field named {PLACEHOLDER!r}")
    # WebKitGTK versions differ in whether an unlabelled textarea exposes its
    # placeholder to AT-SPI. A separate exact Home heading plus the only
    # editable field in its scoped window is sufficient to identify it.
    if any(node.get_role() == Atspi.Role.HEADING and has_exact_text(node, HOME_HEADING) for node in nodes):
        return require_one(candidates, nodes, "editable field in the verified Home view")
    raise RuntimeError(f"The accessible Home view was not identified by {HOME_HEADING!r} or {PLACEHOLDER!r}")


def create_button(nodes):
    return require_one([node for node in nodes if node.get_role() == Atspi.Role.PUSH_BUTTON
                        and node.get_name() == CREATE and states(node, Atspi.StateType.SHOWING)], nodes, repr(CREATE))


def value(node):
    text = node.get_text_iface()
    if text is None:
        raise RuntimeError("The verified Home field does not expose its value")
    return text.get_text(0, -1)


def require_active_window(window):
    active = subprocess.check_output(["xprop", "-root", "_NET_ACTIVE_WINDOW"], text=True, timeout=2)
    match = re.search(r"window id # (0x[0-9a-f]+)", active, re.IGNORECASE)
    if match is None or int(match[1], 16) != int(window, 16):
        raise RuntimeError(f"Focus left the verified X11 window {window}: {active.strip()}")


def focus_for_keyboard(node, window):
    if not states(node, Atspi.StateType.FOCUSED):
        component = node.get_component_iface()
        if component is None or not component.grab_focus():
            raise RuntimeError("The verified Home field could not take keyboard focus")
    if not states(node, Atspi.StateType.FOCUSED):
        raise RuntimeError("AT-SPI could not confirm Home field focus")
    require_active_window(window)


def send_return(window):
    # Jammy's AT-SPI can report success even when its key synthesis call fails.
    # XTEST plus a keymap round trip verifies both events at the X server.
    x11 = ctypes.CDLL("libX11.so.6")
    xtst = ctypes.CDLL("libXtst.so.6")
    x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
    x11.XOpenDisplay.restype = ctypes.c_void_p
    x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
    x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
    x11.XKeysymToKeycode.restype = ctypes.c_ubyte
    x11.XQueryKeymap.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ubyte)]
    xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]

    display = x11.XOpenDisplay(None)
    if not display:
        raise RuntimeError("Could not connect to the private X11 desktop")
    try:
        keycode = x11.XKeysymToKeycode(display, RETURN_KEYSYM)
        if not keycode:
            raise RuntimeError("The private X11 keymap does not define Return")
        keymap = (ctypes.c_ubyte * 32)()
        byte, bit = divmod(keycode, 8)

        def return_is_down():
            x11.XQueryKeymap(display, keymap)
            return bool(keymap[byte] & (1 << bit))

        if return_is_down():
            raise RuntimeError("Return was already held before the Home check")
        require_active_window(window)
        if not xtst.XTestFakeKeyEvent(display, keycode, True, 0):
            raise RuntimeError("XTEST refused to press Return")
        try:
            if not return_is_down():
                raise RuntimeError("The X server did not register Return being pressed")
        finally:
            if not xtst.XTestFakeKeyEvent(display, keycode, False, 0):
                raise RuntimeError("XTEST refused to release Return")
        if return_is_down():
            raise RuntimeError("The X server did not register Return being released")
    finally:
        x11.XCloseDisplay(display)


def main():
    assert os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    assert os.environ.get("DISPLAY") and os.environ.get("DBUS_SESSION_BUS_ADDRESS")
    operation, *args = sys.argv[1:]
    if operation in ("initialize", "restore"):
        properties = dbus.Interface(dbus.SessionBus().get_object("org.a11y.Bus", "/org/a11y/bus"),
                                    "org.freedesktop.DBus.Properties")
        original = properties.Get("org.a11y.Status", "IsEnabled", timeout=4)
        changed = operation == "initialize" or args == ["true"]
        properties.Set("org.a11y.Status", "IsEnabled", dbus.Boolean(changed), timeout=4)
        if operation == "initialize" and Atspi.init() not in (0, 1):
            properties.Set("org.a11y.Status", "IsEnabled", original, timeout=4)
            raise RuntimeError("AT-SPI initialization failed")
        print(json.dumps({"previousEnabled": bool(original)}))
        return

    if Atspi.init() not in (0, 1):
        raise RuntimeError("AT-SPI initialization failed")
    Atspi.set_timeout(750, 4000)
    pid, title, window, request = args
    require_active_window(window)
    nodes = scoped_nodes(int(pid), title)
    if operation == "inspect":
        print(json.dumps(describe_tree(nodes), ensure_ascii=False))
        return
    if operation == "ready":
        if value(editor(nodes)):
            raise RuntimeError("The verified Home field must initially be empty")
    elif operation == "type":
        node = editor(nodes)
        if value(node):
            raise RuntimeError("Refusing to edit a nonempty Home field")
        focus_for_keyboard(node, window)
        if not Atspi.generate_keyboard_event(0, request, Atspi.KeySynthType.STRING):
            raise RuntimeError("The native typing event was rejected")
    elif operation in ("preview", "enter", "activate"):
        node = editor(nodes)
        if value(node) != request:
            raise RuntimeError("The verified Home field does not contain the exact fixture request")
        button = create_button(nodes)
        if not states(button, Atspi.StateType.ENABLED, Atspi.StateType.SENSITIVE):
            raise RuntimeError(f"{CREATE!r} is not enabled")
        if operation == "enter":
            focus_for_keyboard(node, window)
            send_return(window)
        elif operation == "activate":
            action = button.get_action_iface()
            choices = [] if action is None else [index for index in range(action.get_n_actions())
                                                   if action.get_action_name(index) in ("click", "press", "activate")]
            if len(choices) != 1:
                raise RuntimeError(f"{CREATE!r} does not export a unique named activation action")
            require_active_window(window)
            if not action.do_action(choices[0]):
                raise RuntimeError(f"The native activation of {CREATE!r} was rejected")
    else:
        raise ValueError(f"Unknown AT-SPI operation {operation!r}")
    print(json.dumps({"operation": operation, "pid": int(pid), "window": window}))


if __name__ == "__main__":
    main()
