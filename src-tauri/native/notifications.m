// Calls run on ListCove's background command or reminder worker.
// Completion handlers retain their semaphore and captured state even after timeout.
#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>

static BOOL has_bundle(void) {
    return [NSBundle.mainBundle.bundleURL.pathExtension isEqualToString:@"app"];
}

@interface ListCoveNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation ListCoveNotificationDelegate
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))completion {
    completion(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList |
               UNNotificationPresentationOptionSound);
}
@end

void lc_notification_setup(void) {
    if (!has_bundle()) return;
    static ListCoveNotificationDelegate *delegate;
    delegate = [ListCoveNotificationDelegate new];
    [UNUserNotificationCenter currentNotificationCenter].delegate = delegate;
}

int lc_notification_permission(void) {
    @autoreleasepool {
        if (!has_bundle()) return -2;
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        __block NSInteger status = -1;
        [[UNUserNotificationCenter currentNotificationCenter] getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
            status = settings.authorizationStatus;
            dispatch_semaphore_signal(done);
        }];
        if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC))) return -1;
        return (int)status;
    }
}

int lc_notification_authorize(void) {
    @autoreleasepool {
        if (!has_bundle()) return -2;
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        __block BOOL granted = NO;
        [[UNUserNotificationCenter currentNotificationCenter]
            requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound
            completionHandler:^(BOOL allowed, NSError *error) {
                granted = allowed && error == nil;
                dispatch_semaphore_signal(done);
            }];
        if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC))) return -1;
        return granted ? 1 : 0;
    }
}

int lc_notification_send(const char *body) {
    @autoreleasepool {
        if (!has_bundle()) return -2;
        UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
        content.title = @"ListCove";
        content.body = [NSString stringWithUTF8String:body];
        content.sound = [UNNotificationSound defaultSound];
        UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:NSUUID.UUID.UUIDString content:content trigger:nil];
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        __block BOOL ok = NO;
        [[UNUserNotificationCenter currentNotificationCenter] addNotificationRequest:request withCompletionHandler:^(NSError *error) {
            ok = error == nil;
            dispatch_semaphore_signal(done);
        }];
        if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC))) return -1;
        return ok ? 1 : 0;
    }
}
