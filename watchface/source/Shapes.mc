import Toybox.Graphics;
import Toybox.Lang;

const AMBER = 0xFFB547;
const CORAL = 0xFF5D6C;

// Square numerals with rounded corners, made for this face: a filled block with its openings cut out in black
module Digits {
    function draw(dc as Dc, n as Number, x as Number, y as Number, w as Number, h as Number, t as Number) as Void {
        var r = t * 2 / 3, in = t / 3, hole = (h - 3 * t) / 2, low = y + 2 * t + hole;
        if (n == 1) { // a short flag, so that it cannot be taken for a 7
            var stem = x + (w - t) / 2 + w / 10;
            dc.fillRoundedRectangle(stem, y, t, h, in);
            dc.fillRoundedRectangle(stem - w / 5, y, w / 5 + t / 2, t, in);
            return;
        }
        dc.fillRoundedRectangle(x, y, w, h, r);
        dc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_TRANSPARENT);
        if (n == 0) { dc.fillRoundedRectangle(x + t, y + t, w - 2 * t, h - 2 * t, in); return; }
        if (n == 7) { dc.fillRoundedRectangle(x - in, y + t, w - t + in, h, in); return; }
        if (n == 4) {
            dc.fillRoundedRectangle(x + t, y - in, w - 2 * t, t + hole + in, in);
            dc.fillRoundedRectangle(x - in, low, w - t + in, h, in);
            return;
        }
        var left = n == 2 || n == 3, right = n == 5 || n == 6; // where the upper opening leads
        dc.fillRoundedRectangle(left ? x - in : x + t, y + t, w - 2 * t + (left || right ? t + in : 0), hole, in);
        left = n == 3 || n == 5 || n == 9;
        right = n == 2;
        dc.fillRoundedRectangle(left ? x - in : x + t, low, w - 2 * t + (left || right ? t + in : 0), hole, in);
    }

    function pair(dc as Dc, n as Number, x as Number, y as Number, t as Number, color as Number) as Void {
        dc.setColor(color, Graphics.COLOR_TRANSPARENT);
        draw(dc, n / 10, x, y, 68, 118, t);
        dc.setColor(color, Graphics.COLOR_TRANSPARENT);
        draw(dc, n % 10, x + 78, y, 68, 118, t);
    }
}

module Icons {
    function heart(dc as Dc, x as Number, y as Number) as Void {
        dc.setColor(CORAL, Graphics.COLOR_TRANSPARENT);
        dc.fillCircle(x - 5, y - 3, 6);
        dc.fillCircle(x + 5, y - 3, 6);
        dc.fillPolygon([[x - 10, y], [x + 10, y], [x, y + 10]] as Array<Graphics.Point2D>);
    }
    function steps(dc as Dc, x as Number, y as Number) as Void {
        dc.setColor(LIME, Graphics.COLOR_TRANSPARENT);
        dc.fillEllipse(x - 6, y - 1, 4, 7);
        dc.fillCircle(x - 6, y + 9, 3);
        dc.fillEllipse(x + 6, y - 5, 4, 7);
        dc.fillCircle(x + 6, y + 5, 3);
    }
    function flame(dc as Dc, x as Number, y as Number) as Void {
        dc.setColor(AMBER, Graphics.COLOR_TRANSPARENT);
        dc.fillCircle(x, y + 3, 8);
        dc.fillPolygon([[x - 8, y + 1], [x - 5, y - 5], [x - 2, y - 3], [x + 1, y - 12], [x + 7, y - 3], [x + 8, y + 3]] as Array<Graphics.Point2D>);
        dc.setColor(Graphics.COLOR_BLACK, Graphics.COLOR_TRANSPARENT);
        dc.fillCircle(x, y + 6, 3);
    }
}

function text(dc as Dc, x as Number, y as Number, font as VectorFont, value as String, color as Number, align as Number) as Void {
    dc.setColor(color, Graphics.COLOR_TRANSPARENT);
    dc.drawText(x, y, font, value, align);
}

// A long name loses its last words, or ends in dots when even the first word is too long
function fit(dc as Dc, name as String, font as VectorFont, width as Number) as String {
    var cut = name, n = name.length();
    while (n > 0 && dc.getTextWidthInPixels(cut, font) > width) {
        n--;
        while (n > 0 && !" ".equals(name.substring(n, n + 1))) { n--; }
        cut = name.substring(0, n) as String;
    }
    if (n > 0) { return cut; }
    n = name.length();
    while (n > 1 && dc.getTextWidthInPixels(name.substring(0, n) + "...", font) > width) { n--; }
    return name.substring(0, n) + "...";
}
