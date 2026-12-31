// Draw each caption with µStreamer's own blank.c.
#include <stdio.h>
#include "libs/logging.h"
#include "ustreamer/blank.h"
int main(void) {
	US_LOGGING_INIT;
	const char *t[] = {
		"< NO LIVE VIDEO >",
		"< WAITING FOR CLIENTS >\n \n   The camera is idle  ",
		"< NO CAPTURE DEVICE >\n \n  Possible reasons:  \n \n  - Device unplugged \n \n  - Bad config       \n \n  - Malfunction      ",
		"< NO VIDEO SOURCE >\n \n Possible reasons: \n \n - Source is off   \n \n - Cable problems  ",
		"< NO SIGNAL DETECTED >\n \n   Possible reasons:  \n \n   - Video suspended  \n \n   - Cable problems   ",
		"< NO SYNC WITH SIGNAL >\n \n   Possible reasons:   \n \n   - Source is crazy   \n \n   - Cable problems    ",
		"< UNSUPPORTED SIGNAL TIMINGS >\n \n      Possible reasons:       \n \n    - Too high frequency      \n \n    - Source ignores EDID     \n \n    - Invalid EDID            "};
	const char *n[] = {"live", "clients", "device", "source", "signal", "sync", "timings"};
	for (int i = 0; i < 7; i++) {
		us_blank_s *b = us_blank_init();
		us_blank_draw(b, t[i], 2560, 1440);
		char p[64]; snprintf(p, 64, "caption-%s.jpg", n[i]);
		FILE *f = fopen(p, "wb"); fwrite(b->jpeg->data, 1, b->jpeg->used, f); fclose(f);
		us_blank_destroy(b);
	}
}
