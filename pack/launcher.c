// macOS launcher. Replace this process so termination reaches Node directly.
// Resolve the actual bundle path, including when Finder relocates the app.
#include <limits.h>
#include <mach-o/dyld.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
    char binary[PATH_MAX], resolved[PATH_MAX];
    uint32_t length = sizeof(binary);
    if (_NSGetExecutablePath(binary, &length) || !realpath(binary, resolved))
        return 1;
    char *slash = strrchr(resolved, '/');
    if (!slash) return 1;
    *slash = '\0';
    if (chdir(resolved) || chdir("../Resources/app")) return 1;
    unsetenv("NODE_OPTIONS");
    unsetenv("NODE_PATH");
    unsetenv("NODE_COMPILE_CACHE");
    char *args[] = {"../../Helpers/node", "server.mjs", NULL, NULL};
    if (argc == 2 && strcmp(argv[1], "--no-open") == 0)
        args[2] = "--no-open";
    execv(args[0], args);
    perror("Council Room: unable to start the bundled runtime");
    return 1;
}
