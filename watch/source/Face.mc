import Toybox.Background;
import Toybox.Complications;
import Toybox.Lang;
import Toybox.PersistedContent;
import Toybox.System;

// Passes the next workouts and the weekly goal on to the FitCoach watch face (watchface/)
(:background) module Face {
    function publish(code as Number, data as Dictionary or String or PersistedContent.Iterator or Null) as Void {
        var text = code == 200 && data instanceof Dictionary ? data["face"] : code == 401 ? "" : null; // 401: unlinked
        if (!(text instanceof String)) { return; }
        // Right after an install the watch may not know the complication yet; the next refresh tries again
        try { Complications.updateComplication(0, { :value => text }); } catch (e) { System.println("Face: " + e.getErrorMessage()); }
    }
}

// Every half hour, also while the app is closed
(:background) class Refresh extends System.ServiceDelegate {
    function initialize() { ServiceDelegate.initialize(); }
    function onTemporalEvent() as Void {
        if (Server.token() == null) { Background.exit(null); }
        Server.plans(method(:onPlans));
    }
    function onPlans(code as Number, data as Dictionary or String or PersistedContent.Iterator or Null) as Void {
        Face.publish(code, data);
        Background.exit(null);
    }
}
