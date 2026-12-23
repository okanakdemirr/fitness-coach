import Toybox.Lang;
import Toybox.PersistedContent;
import Toybox.System;
import Toybox.WatchUi;

class PlansDelegate extends WatchUi.Menu2InputDelegate {
    private var _item as MenuItem or Null = null; // being fetched
    private var _when as String or Null = null;

    function initialize() { Menu2InputDelegate.initialize(); }

    function onSelect(item as MenuItem) as Void {
        if (_item != null) { return; }
        var id = item.getId();
        if (id instanceof PersistedContent.Workout) { System.exitTo(id.toIntent()); return; }
        _item = item;
        _when = item.getSubLabel() as String or Null;
        item.setSubLabel("Loading...");
        WatchUi.requestUpdate();
        Server.plan(id as String, method(:onPlan));
    }

    function onPlan(code as Number, data as Dictionary or String or PersistedContent.Iterator or Null) as Void {
        var item = _item as MenuItem;
        _item = null;
        var workout = code == 200 && data instanceof PersistedContent.Iterator ? data.next() : null;
        if (workout instanceof PersistedContent.Workout) {
            item.setSubLabel(_when);
            replaceOlder(workout);
            System.exitTo(workout.toIntent());
            return;
        }
        item.setSubLabel(code == 200 ? "The watch refused it" : Server.problem(code));
        WatchUi.requestUpdate();
    }

    // Keeps one copy of each plan on the watch, the newest
    private function replaceOlder(workout as PersistedContent.Workout) as Void {
        var old = [] as Array<PersistedContent.Workout>;
        var saved = PersistedContent.getAppWorkouts();
        for (var w = saved.next(); w != null; w = saved.next()) {
            if (w instanceof PersistedContent.Workout && w.getId() != workout.getId() && w.getName().equals(workout.getName())) { old.add(w); }
        }
        for (var i = 0; i < old.size(); i++) { old[i].remove(); }
    }
}
