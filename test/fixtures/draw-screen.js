// Offline bitmap for the Vision test. A zero font size leaves just the desktop.
ObjC.import('AppKit');
function run([file, size, part]) {
  const ctx = $.CGBitmapContextCreate($(), 2560, 1440, 8, 0, $.CGColorSpaceCreateDeviceRGB(), 5);
  $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithCGContextFlipped(ctx, false));
  const rect = (x, y, w, h, gray) => {
    $.CGContextSetGrayFillColor(ctx, gray, 1);
    $.CGContextFillRect(ctx, $.CGRectMake(x, y, w, h));
  };
  const text = (s, x, y, n = Number(size)) => $(s).drawAtPointWithAttributes($.NSMakePoint(x, y), $({ NSFont: $.NSFont.systemFontOfSize(n), NSColor: $.NSColor.blackColor }));
  rect(0, 0, 2560, 1440, 0.83);
  text('Finder    File    Edit    View    Go    Window    Help', 36, 1412, 16);
  text('Documents and Projects', 126, 1127, 21);
  if (Number(size)) {
    rect(1120, 633, 320, 174, 0.98);
    text('Allow "Example" to find', 1204, 760);
  }
  if (Number(size) && part !== 'heading') {
    text('devices on local networks?', 1196, 741);
    rect(1144, 665, 130, 29, 0.87);
    rect(1286, 665, 130, 29, 0.75);
    text("Don't Allow", 1176, 672);
    text('Allow', 1334, 672);
  }
  const rep = $.NSBitmapImageRep.alloc.initWithCGImage($.CGBitmapContextCreateImage(ctx));
  const jpeg = rep.representationUsingTypeProperties(3, $({ NSImageCompressionFactor: 0.78 }));
  if (!jpeg.writeToFileAtomically(file, true)) throw Error('Could not write the test picture');
}
