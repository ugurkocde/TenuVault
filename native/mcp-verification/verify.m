#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>

// One short-lived process and a fresh context per decision. Credentials never enter the app.
int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 1) return 1;
        char line[256];
        if (!fgets(line, sizeof(line), stdin) || !strchr(line, '\n')) return 1;
        NSString *reason = [[NSString stringWithUTF8String:line]
            stringByTrimmingCharactersInSet:[NSCharacterSet newlineCharacterSet]];
        if (![reason hasPrefix:@"TenuVault Local MCP "]) return 1;

        LAContext *context = [[LAContext alloc] init];
        context.touchIDAuthenticationAllowableReuseDuration = 0;
        LAPolicy policy = LAPolicyDeviceOwnerAuthentication;
        if (![context canEvaluatePolicy:policy error:NULL]) return 1;
        dispatch_semaphore_t finished = dispatch_semaphore_create(0);
        __block BOOL verified = NO;
        [context evaluatePolicy:policy localizedReason:reason reply:^(BOOL success, NSError *error) {
            verified = success && error == nil;
            dispatch_semaphore_signal(finished);
        }];
        long timedOut = dispatch_semaphore_wait(finished, dispatch_time(DISPATCH_TIME_NOW, 85 * NSEC_PER_SEC));
        [context invalidate];
        if (timedOut || !verified) return 1;
        puts("verified");
        return 0;
    }
}
