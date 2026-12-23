import Toybox.Application;
import Toybox.Lang;
import Toybox.WatchUi;

// Lists your FitCoach plans and opens the chosen one in the watch's own strength activity.
class FitCoachApp extends Application.AppBase {
    function initialize() { AppBase.initialize(); }

    function getInitialView() as [Views] or [Views, InputDelegates] {
        var view = new MainView();
        return [view, new MainDelegate(view)];
    }
}
