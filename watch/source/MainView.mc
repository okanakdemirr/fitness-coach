import Toybox.Application;
import Toybox.Graphics;
import Toybox.Lang;
import Toybox.PersistedContent;
import Toybox.System;
import Toybox.Timer;
import Toybox.WatchUi;

const LIME = 0xC6F24E;
const GREY = 0xAAB2A6;

// The first screen: loading, the code that links the watch, or what went wrong. The plans open on top of it.
class MainView extends WatchUi.View {
    private var _title as String = "FitCoach";
    private var _hint as String = "Loading...";
    private var _key as String or Null = null; // proves that this watch asked for the code
    private var _busy as Boolean = false;
    private var _listed as Boolean = false;
    private var _timer as Timer.Timer = new Timer.Timer();

    function initialize() { View.initialize(); }

    function onShow() as Void {
        // Coming back from the list leaves the app
        if (_listed) { System.exit(); }
        if (_key != null) { _timer.start(method(:ask), 5000, true); }
        load();
    }
    function onHide() as Void { _timer.stop(); }

    function onUpdate(dc as Dc) as Void {
        dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_BLACK);
        dc.clear();
        var width = (dc.getWidth() * 0.78).toNumber(), x = dc.getWidth() / 2, y = dc.getHeight() / 2;
        dc.drawText(x, y - 40, _key == null ? Graphics.FONT_MEDIUM : Graphics.FONT_NUMBER_MILD, _title, Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER);
        dc.setColor(_key == null ? LIME : GREY, Graphics.COLOR_TRANSPARENT);
        var hint = Graphics.fitTextToArea(_hint, Graphics.FONT_XTINY, width, 130, true);
        if (hint != null) { dc.drawText(x, y + 10, Graphics.FONT_XTINY, hint, Graphics.TEXT_JUSTIFY_CENTER); }
    }

    // Also what a tap does: try again
    function load() as Void {
        if (_busy || _key != null) { return; }
        _busy = true;
        show("FitCoach", "Loading...");
        if (Server.token() == null) { Server.post("/pair", null, method(:onCode)); } else { Server.plans(method(:onPlans)); }
    }

    // ----- linking -----

    function onCode(code as Number, data as Dictionary or String or PersistedContent.Iterator or Null) as Void {
        _busy = false;
        if (code != 200 || !(data instanceof Dictionary)) { show("FitCoach", Server.problem(code) + ". Tap to retry"); return; }
        var digits = data["code"] as String;
        _key = data["key"] as String;
        show(digits.substring(0, 3) + " " + digits.substring(3, 6), "Enter this code in FitCoach: Settings, Watch app");
        _timer.start(method(:ask), 5000, true);
    }

    function ask() as Void {
        if (_busy || _key == null) { return; }
        _busy = true;
        Server.post("/token", _key, method(:onToken));
    }

    function onToken(code as Number, data as Dictionary or String or PersistedContent.Iterator or Null) as Void {
        _busy = false;
        if (code == 200 && data instanceof Dictionary) {
            if (data["linked"] != true) { return; }
            Server.setToken(data["token"] as String);
        } else if (code != 410) { return; } // no connection for a moment: ask again
        _timer.stop();
        _key = null;
        load(); // the plans, or a new code when this one has expired
    }

    // ----- plans -----

    function onPlans(code as Number, data as Dictionary or String or PersistedContent.Iterator or Null) as Void {
        _busy = false;
        Face.publish(code, data);
        if (code == 401) { // unlinked in FitCoach
            Server.setToken(null);
            load();
            return;
        }
        var menu = new WatchUi.Menu2({ :title => "FitCoach" });
        var count = 0;
        if (code == 200 && data instanceof Dictionary) {
            var plans = data["plans"] as Array<Dictionary>;
            var names = [] as Array<String>;
            for (; count < plans.size(); count++) {
                var plan = plans[count];
                names.add(plan["name"] as String);
                menu.addItem(new WatchUi.MenuItem(plan["name"] as String, plan["when"] as String, plan["id"] as String, null));
            }
            forgetExcept(names);
            if (count == 0) { show("No plans yet", "Create one in FitCoach. Tap to retry"); return; }
        } else {
            // Without the phone, the plans that were opened before are still here
            var saved = PersistedContent.getAppWorkouts();
            for (var w = saved.next(); w != null; w = saved.next()) {
                menu.addItem(new WatchUi.MenuItem((w as PersistedContent.Workout).getName(), "Saved on watch", w as PersistedContent.Workout, null));
                count++;
            }
            if (count == 0) { show("FitCoach", Server.problem(code) + ". Tap to retry"); return; }
        }
        _listed = true;
        WatchUi.pushView(menu, new PlansDelegate(), WatchUi.SLIDE_LEFT);
    }

    // Removes this app's own copies of plans that no longer exist; it cannot touch other workouts
    private function forgetExcept(names as Array<String>) as Void {
        var old = [] as Array<PersistedContent.Workout>;
        var saved = PersistedContent.getAppWorkouts();
        for (var w = saved.next(); w != null; w = saved.next()) {
            if (names.indexOf((w as PersistedContent.Workout).getName()) < 0) { old.add(w as PersistedContent.Workout); }
        }
        for (var i = 0; i < old.size(); i++) { old[i].remove(); }
    }

    private function show(title as String, hint as String) as Void {
        _title = title;
        _hint = hint;
        WatchUi.requestUpdate();
    }
}

class MainDelegate extends WatchUi.BehaviorDelegate {
    private var _view as MainView;
    function initialize(view as MainView) { BehaviorDelegate.initialize(); _view = view; }
    function onSelect() as Boolean { _view.load(); return true; }
}
