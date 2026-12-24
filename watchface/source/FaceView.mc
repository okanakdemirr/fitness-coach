import Toybox.Activity;
import Toybox.ActivityMonitor;
import Toybox.Graphics;
import Toybox.Lang;
import Toybox.Math;
import Toybox.System;
import Toybox.Time;
import Toybox.Time.Gregorian;
import Toybox.WatchUi;

const LIME = 0xC6F24E;
const BONE = 0xF2F5F0;
const ASH = 0x9AA297;  // labels
const IRON = 0x3A403B; // what is still to do
const MID = Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER;
const LEFT = Graphics.TEXT_JUSTIFY_LEFT | Graphics.TEXT_JUSTIFY_VCENTER;
const RIGHT = Graphics.TEXT_JUSTIFY_RIGHT | Graphics.TEXT_JUSTIFY_VCENTER;

// The time across the whole width, the next workout on a bright strip below it, seconds along the rim
class FaceView extends WatchUi.WatchFace {
    private var _coach as Coach;
    private var _asleep as Boolean = false;
    private var _bold as VectorFont;
    private var _text as VectorFont;

    function initialize(coach as Coach) {
        WatchFace.initialize();
        _coach = coach;
        _bold = Graphics.getVectorFont({ :face => "RobotoCondensedBold", :size => 33 }) as VectorFont;
        _text = Graphics.getVectorFont({ :face => "RobotoCondensedRegular", :size => 28 }) as VectorFont;
    }

    function onEnterSleep() as Void { _asleep = true; WatchUi.requestUpdate(); }
    function onExitSleep() as Void { _asleep = false; WatchUi.requestUpdate(); }

    function onUpdate(dc as Dc) as Void {
        dc.setColor(BONE, Graphics.COLOR_BLACK);
        dc.clear();
        dc.setAntiAlias(true);
        _coach.update();
        var clock = System.getClockTime();
        var hour = System.getDeviceSettings().is24Hour ? clock.hour : (clock.hour + 11) % 12 + 1;
        if (_asleep && System.getDeviceSettings().requiresBurnInProtection) { drawDim(dc, hour, clock.min); } else { drawFull(dc, hour, clock.min, clock.sec); }
    }

    // Always-on: thin, dim lines that move by more than their width every minute, so nothing burns in
    private function drawDim(dc as Dc, hour as Number, minute as Number) as Void {
        var x = (minute % 5 - 2) * 7, y = (minute * 2 % 5 - 2) * 7;
        Digits.pair(dc, hour, 34 + x, 116 + y, 5, 0x7A8077);
        Digits.pair(dc, minute, 210 + x, 116 + y, 5, 0x7A8077);
        dc.setColor(0x7A8077, Graphics.COLOR_TRANSPARENT);
        dc.fillRectangle(192 + x, 149 + y, 6, 6);
        dc.fillRectangle(192 + x, 195 + y, 6, 6);
        if (_coach.plan != null) { text(dc, 195 + x, 273 + y, _text, fit(dc, _coach.plan as String, _text, 230), 0x6E8A2A, MID); }
    }

    private function drawFull(dc as Dc, hour as Number, minute as Number, second as Number) as Void {
        for (var s = 0; s < 60; s++) {
            var a = Math.toRadians(s * 6 - 90), c = Math.cos(a), n = Math.sin(a);
            var in = s % 5 == 0 ? 178 : 184;
            dc.setPenWidth(s == second ? 7 : 3);
            dc.setColor(s == second ? BONE : s < second ? LIME : IRON, Graphics.COLOR_TRANSPARENT);
            dc.drawLine(195 + c * in, 195 + n * in, 195 + c * 193, 195 + n * 193);
        }
        var today = Gregorian.info(Time.now(), Time.FORMAT_MEDIUM);
        var info = ActivityMonitor.getInfo();
        text(dc, 195, 44, _text, Lang.format("$1$ $2$ $3$", [today.day_of_week, today.day, today.month]), ASH, MID);
        Icons.heart(dc, 98, 86);
        text(dc, 115, 85, _bold, number(heartRate()), BONE, LEFT);
        text(dc, 195, 85, _bold, second.format("%02d"), LIME, MID);
        Icons.flame(dc, 244, 86);
        text(dc, 259, 85, _bold, number(info.calories), BONE, LEFT);

        Digits.pair(dc, hour, 34, 116, 19, BONE);
        dc.setColor(LIME, Graphics.COLOR_TRANSPARENT);
        dc.fillRoundedRectangle(189, 146, 12, 12, 4);
        dc.fillRoundedRectangle(189, 192, 12, 12, 4);
        Digits.pair(dc, minute, 210, 116, 19, BONE);

        dc.setColor(LIME, Graphics.COLOR_TRANSPARENT);
        dc.fillRoundedRectangle(62, 250, 266, 46, 14);
        if (_coach.plan == null) {
            text(dc, 195, 273, _bold, _coach.goal > 0 ? "No plan ahead" : "Open FitCoach", Graphics.COLOR_BLACK, MID);
        } else {
            var room = 234 - dc.getTextWidthInPixels(_coach.day, _text) - 10;
            text(dc, 78, 273, _bold, fit(dc, _coach.plan as String, _bold, room), Graphics.COLOR_BLACK, LEFT);
            text(dc, 312, 273, _text, _coach.day, 0x2C3A08, RIGHT);
        }

        var goal = _coach.goal, left = goal > 0 ? 104 : 150;
        Icons.steps(dc, left, 324);
        text(dc, left + 17, 324, _bold, number(info.steps), BONE, LEFT);
        for (var i = 0; i < goal; i++) {
            dc.setColor(i < _coach.done ? LIME : IRON, Graphics.COLOR_TRANSPARENT);
            dc.fillRoundedRectangle(212 + i * 48 / goal, 316, 48 / goal - 3, 16, 3);
        }
        if (goal > 0) { text(dc, 266, 324, _bold, _coach.done + "/" + goal, BONE, LEFT); }
    }

    private function heartRate() as Number or Null {
        var activity = Activity.getActivityInfo();
        if (activity != null && activity.currentHeartRate != null) { return activity.currentHeartRate; }
        // The last measurement, unless it is old
        var last = ActivityMonitor.getHeartRateHistory(new Time.Duration(600), true).next();
        return last == null || last.heartRate == ActivityMonitor.INVALID_HR_SAMPLE ? null : last.heartRate;
    }

    private function number(n as Number or Null) as String {
        return n == null ? "--" : n < 1000 ? n.toString() : (n / 1000) + "," + (n % 1000).format("%03d");
    }
}
