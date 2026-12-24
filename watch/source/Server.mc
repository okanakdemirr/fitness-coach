import Toybox.Application;
import Toybox.Communications;
import Toybox.Lang;
import Toybox.PersistedContent;

(:release, :background) const SERVER = "https://fitcoach.tail08d4b8.ts.net/watch";
(:debug, :background) const SERVER = "http://localhost:5196/watch";

typedef Answer as Method(code as Number, data as Dictionary or String or PersistedContent.Iterator or Null) as Void;

(:background) module Server {
    function token() as String or Null { return Application.Storage.getValue("token") as String or Null; }
    function setToken(token as String or Null) as Void {
        if (token == null) { Application.Storage.deleteValue("token"); } else { Application.Storage.setValue("token", token); }
    }

    function post(path as String, key as String or Null, answer as Answer) as Void {
        var headers = { "Content-Type" => Communications.REQUEST_CONTENT_TYPE_JSON };
        if (key != null) { headers.put("Authorization", "Bearer " + key); }
        Communications.makeWebRequest(SERVER + path, {}, {
            :method => Communications.HTTP_REQUEST_METHOD_POST, :headers => headers, :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_JSON
        }, answer);
    }

    function plans(answer as Answer) as Void {
        Communications.makeWebRequest(SERVER + "/plans", null, {
            :method => Communications.HTTP_REQUEST_METHOD_GET, :headers => { "Authorization" => "Bearer " + token() }, :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_JSON
        }, answer);
    }

    function plan(id as String, answer as Answer) as Void {
        Communications.makeWebRequest(SERVER + "/plan.fit", { "id" => id }, {
            :method => Communications.HTTP_REQUEST_METHOD_GET, :headers => { "Authorization" => "Bearer " + token() }, :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_FIT
        }, answer);
    }

    // What to tell the user about a request that failed
    function problem(code as Number) as String {
        if (code == Communications.BLE_CONNECTION_UNAVAILABLE) { return "Phone not connected"; }
        if (code < 0 || code == 0) { return "No connection (" + code + ")"; }
        return "Server problem (" + code + ")";
    }
}
