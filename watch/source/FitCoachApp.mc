import Toybox.Application;
import Toybox.Background;
import Toybox.Lang;
import Toybox.System;
import Toybox.Time;
import Toybox.WatchUi;

// Lists your FitCoach plans and opens the chosen one in the watch's own strength activity.
(:background) class FitCoachApp extends Application.AppBase {
    function initialize() { AppBase.initialize(); }

    function getInitialView() as [Views] or [Views, InputDelegates] {
        Background.registerForTemporalEvent(new Time.Duration(30 * 60));
        var view = new MainView();
        return [view, new MainDelegate(view)];
    }

    function getServiceDelegate() as [ServiceDelegate] { return [new Refresh()]; }
}
