import Toybox.Complications;
import Toybox.Lang;
import Toybox.System;
import Toybox.Time;
import Toybox.Time.Gregorian;
import Toybox.WatchUi;

// The next workout and the weekly goal, as published by the FitCoach app on this watch:
// "done/goal", the Monday it counts from, then "date name" for each workout to come, one per line
class Coach {
    var plan as String or Null = null;
    var day as String = "";
    var done as Number = 0;
    var goal as Number = 0; // 0: not known
    private var _id as Complications.Id or Null = null;
    private var _lines as Array<String> = [] as Array<String>;
    private var _worked as String = ""; // the date that the fields above are for

    function initialize() {
        Complications.registerComplicationChangeCallback(method(:onChange));
        find();
    }

    // FitCoach may be installed after this face
    function find() as Void {
        if (_id != null) { return; }
        var all = Complications.getComplications();
        for (var c = all.next(); c != null; c = all.next()) {
            if (c.getType() == Complications.COMPLICATION_TYPE_INVALID && "FitCoach plan".equals(c.longLabel)) {
                _id = c.complicationId;
                Complications.subscribeToUpdates(c.complicationId);
                onChange(c.complicationId);
                return;
            }
        }
    }

    function onChange(id as Complications.Id) as Void {
        if (_id == null || !id.equals(_id)) { return; }
        try {
            var value = Complications.getComplication(id).value;
            _lines = value instanceof String ? split(value) : [] as Array<String>;
        } catch (e instanceof Complications.ComplicationNotFoundException) {
            _id = null;
            _lines = [] as Array<String>;
        }
        _worked = "";
        WatchUi.requestUpdate();
    }

    function open() as Boolean {
        if (_id == null) { return false; }
        try { Complications.exitTo(_id as Complications.Id); } catch (e) { return false; }
        return true;
    }

    // Dates are compared here, so the day and the week are right without a new message
    function update() as Void {
        var today = iso(0);
        if (_worked.equals(today)) { return; }
        _worked = today;
        find();
        plan = null;
        goal = 0;
        if (_lines.size() < 2) { return; }
        var slash = _lines[0].find("/") as Number;
        done = (_lines[0].substring(0, slash) as String).toNumber() as Number;
        goal = (_lines[0].substring(slash + 1, _lines[0].length()) as String).toNumber() as Number;
        if (iso(-7).compareTo(_lines[1]) >= 0) { done = 0; } // a new week
        for (var i = 2; i < _lines.size() && plan == null; i++) {
            var date = _lines[i].substring(0, 10) as String;
            if (date.compareTo(today) < 0) { continue; }
            plan = _lines[i].substring(11, _lines[i].length());
            day = date.equals(today) ? "Today" : weekday(date);
        }
    }

    private function iso(days as Number) as String {
        // Noon, so that a change of the clocks cannot move the date
        var t = Gregorian.info(Time.today().add(new Time.Duration(43200 + days * 86400)), Time.FORMAT_SHORT);
        return Lang.format("$1$-$2$-$3$", [t.year, (t.month as Number).format("%02d"), t.day.format("%02d")]);
    }
    private function weekday(date as String) as String {
        for (var n = 1; n < 8; n++) {
            if (iso(n).equals(date)) { return Gregorian.info(Time.today().add(new Time.Duration(43200 + n * 86400)), Time.FORMAT_MEDIUM).day_of_week as String; }
        }
        return "";
    }
    private function split(value as String) as Array<String> {
        var out = [] as Array<String>;
        for (var at = value.find("\n"); at != null; at = value.find("\n")) {
            out.add(value.substring(0, at) as String);
            value = value.substring(at + 1, value.length()) as String;
        }
        out.add(value);
        return out;
    }
}
