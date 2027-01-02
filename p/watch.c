#include <CoreServices/CoreServices.h>
static void cb(ConstFSEventStreamRef s, void *i, size_t n, void *paths, const FSEventStreamEventFlags f[], const FSEventStreamEventId id[]) {
  for (size_t k = 0; k < n; k++) { printf("heard %s flags 0x%x\n", ((char **)paths)[k], (unsigned)f[k]); } fflush(stdout); }
int main(int c, char **v) {
  CFStringRef p = CFStringCreateWithCString(0, v[1], kCFStringEncodingUTF8);
  FSEventStreamRef s = FSEventStreamCreate(0, cb, 0, CFArrayCreate(0, (const void **)&p, 1, 0), kFSEventStreamEventIdSinceNow, 0.1, kFSEventStreamCreateFlagFileEvents);
  FSEventStreamSetDispatchQueue(s, dispatch_get_main_queue()); FSEventStreamStart(s); dispatch_main(); }
