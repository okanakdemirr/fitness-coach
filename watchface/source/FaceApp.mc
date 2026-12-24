import Toybox.Application;
import Toybox.Lang;
import Toybox.WatchUi;

class FaceApp extends Application.AppBase {
    function initialize() { AppBase.initialize(); }
    function getInitialView() as [Views] or [Views, InputDelegates] {
        var coach = new Coach();
        return [new FaceView(coach), new FaceDelegate(coach)];
    }
}

// Watch faces get no short taps, only touch and hold
class FaceDelegate extends WatchUi.WatchFaceDelegate {
    private var _coach as Coach;
    function initialize(coach as Coach) { WatchFaceDelegate.initialize(); _coach = coach; }
    function onPress(event as ClickEvent) as Boolean {
        var y = event.getCoordinates()[1];
        return y >= 236 && y <= 310 && _coach.open();
    }
}
