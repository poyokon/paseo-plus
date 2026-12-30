#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <CommonCrypto/CommonKeyDerivation.h>
#import <readpassphrase.h>
#import <sys/file.h>
#import <unistd.h>

static void requireOK(BOOL ok) {
    if (!ok) { fputs("Vault unavailable. Check setup, Keychain and bw login.\n", stderr); exit(1); }
}

static NSString *prompt(const char *label) {
    char buf[4096];
    requireOK(readpassphrase(label, buf, sizeof(buf), RPP_REQUIRE_TTY) != NULL);
    NSString *s = [NSString stringWithUTF8String:buf];
    memset_s(buf, sizeof(buf), 0, sizeof(buf));
    requireOK(s.length > 0 && s.length < 4095);
    return s;
}

static NSData *derive(NSString *pin, NSData *salt) {
    requireOK((pin.length == 4 || pin.length == 6) && [pin rangeOfCharacterFromSet:
        [[NSCharacterSet characterSetWithCharactersInString:@"0123456789"] invertedSet]].location == NSNotFound);
    NSMutableData *hash = [NSMutableData dataWithLength:32];
    requireOK(CCKeyDerivationPBKDF(kCCPBKDF2, pin.UTF8String, pin.length, salt.bytes, salt.length,
        kCCPRFHmacAlgSHA256, 600000, hash.mutableBytes, hash.length) == 0);
    return hash;
}

static NSString *profile;

static NSString *profilePath(NSString *value) {
    requireOK([value isKindOfClass:NSString.class] && value.length == 32 &&
        [value rangeOfCharacterFromSet:[[NSCharacterSet characterSetWithCharactersInString:@"0123456789abcdef"] invertedSet]].location == NSNotFound);
    return [NSHomeDirectory() stringByAppendingPathComponent:[@".paseo-plus/vaultwarden/" stringByAppendingString:value]];
}

static NSData *bw(NSArray *args, NSString *password) {
    NSTask *task = [NSTask new];
    NSString *path = [[NSFileManager defaultManager] isExecutableFileAtPath:@"/opt/homebrew/bin/bw"]
        ? @"/opt/homebrew/bin/bw" : @"/usr/local/bin/bw";
    task.executableURL = [NSURL fileURLWithPath:path];
    task.arguments = args;
    NSMutableDictionary *env = [@{@"HOME": NSHomeDirectory(), @"PATH": @"/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"} mutableCopy];
    if (profile) env[@"BITWARDENCLI_APPDATA_DIR"] = profilePath(profile);
    task.environment = env;
    task.currentDirectoryURL = [NSURL fileURLWithPath:NSHomeDirectory()];
    NSPipe *out = [NSPipe pipe], *input = [NSPipe pipe];
    task.standardInput = input;
    task.standardOutput = out;
    task.standardError = [NSFileHandle fileHandleWithNullDevice];
    requireOK([task launchAndReturnError:NULL]);
    if (password) [input.fileHandleForWriting writeData:[[password stringByAppendingString:@"\n"] dataUsingEncoding:NSUTF8StringEncoding]];
    [input.fileHandleForWriting closeFile];
    NSData *data = [out.fileHandleForReading readDataToEndOfFile];
    [task waitUntilExit];
    requireOK(task.terminationStatus == 0 && data.length > 0);
    return data;
}

static NSDictionary *identity(NSDictionary *expected) {
    NSDictionary *info = [NSJSONSerialization JSONObjectWithData:bw(@[@"status", @"--nointeraction"], nil) options:0 error:NULL];
    requireOK([info[@"userId"] isKindOfClass:NSString.class] && [info[@"userId"] length] > 0 &&
              [info[@"serverUrl"] isKindOfClass:NSString.class] && [info[@"serverUrl"] hasPrefix:@"https://"]);
    if (expected) {
        requireOK([info[@"userEmail"] isKindOfClass:NSString.class] &&
            [info[@"userEmail"] caseInsensitiveCompare:expected[@"email"]] == NSOrderedSame &&
            [info[@"serverUrl"] isEqual:expected[@"server"]]);
    }
    return @{@"user":info[@"userId"], @"server":info[@"serverUrl"]};
}

static NSData *unlock(NSString *password) {
    return bw(@[@"unlock", @"--raw", @"--nointeraction", @"--passwordfile", @"/dev/stdin"], password);
}

static NSData *encode(NSDictionary *record) {
    NSData *data = [NSPropertyListSerialization dataWithPropertyList:record
        format:NSPropertyListBinaryFormat_v1_0 options:0 error:NULL];
    requireOK(data != nil);
    return data;
}

int main(int argc, const char **argv) {
    @autoreleasepool {
        requireOK(argc == 2);
        BOOL setup = strcmp(argv[1], "setup") == 0;
        NSString *action = [NSString stringWithUTF8String:argv[1]];
        BOOL enroll = [action isEqual:@"enroll"];
        requireOK(setup || (!isatty(STDOUT_FILENO) &&
            [@[@"open", @"state", @"enroll", @"change", @"logout"] containsObject:action]));
        int fd = open(NSBundle.mainBundle.executablePath.fileSystemRepresentation, O_RDONLY);
        requireOK(fd >= 0 && flock(fd, LOCK_EX | LOCK_NB) == 0);
        NSDictionary *query = @{(__bridge id)kSecClass:(__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrService:@"Paseo Plus Vaultwarden",
            (__bridge id)kSecAttrAccount:@"local-v1"};
        if ([action isEqual:@"state"]) {
            OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, NULL);
            requireOK(status == errSecItemNotFound || status == errSecSuccess);
            puts(status == errSecSuccess ? "ready" : "empty");
            return 0;
        }
        NSMutableDictionary *request = query.mutableCopy;
        request[(__bridge id)kSecReturnData] = @YES;
        CFTypeRef result = NULL;
        OSStatus code = SecItemCopyMatching((__bridge CFDictionaryRef)request, &result);
        NSData *existing = CFBridgingRelease(result);
        requireOK(code == errSecItemNotFound || code == errSecSuccess);
        NSDictionary *fields = nil;
        if (!setup) {
            NSData *input = [NSFileHandle.fileHandleWithStandardInput readDataToEndOfFile];
            fields = [NSJSONSerialization JSONObjectWithData:input options:0 error:NULL];
            requireOK([fields isKindOfClass:NSDictionary.class]);
        }
        if (setup || enroll) {
            if (enroll) {
                if (existing) return 4;
                profile = fields[@"profile"];
                profilePath(profile);
            } else {
                requireOK(isatty(STDIN_FILENO) && isatty(STDOUT_FILENO));
                if (existing) {
                    NSDictionary *old = [NSPropertyListSerialization propertyListWithData:existing options:0 format:NULL error:NULL];
                    profile = old[@"profile"];
                }
            }
            NSDictionary *account = identity(enroll ? fields : nil);
            NSString *master = enroll ? fields[@"master"] : prompt("Vaultwarden master password: ");
            NSString *pin = enroll ? fields[@"pin"] : prompt("New 4-digit PIN: ");
            requireOK(master.length > 0 && [master rangeOfCharacterFromSet:NSCharacterSet.newlineCharacterSet].location == NSNotFound);
            requireOK(pin.length == 4);
            if (setup) requireOK([pin isEqualToString:prompt("Repeat PIN: ")]);
            NSMutableData *salt = [NSMutableData dataWithLength:16];
            requireOK(SecRandomCopyBytes(kSecRandomDefault, salt.length, salt.mutableBytes) == errSecSuccess);
            NSData *hash = derive(pin, salt);
            unlock(master);
            NSMutableDictionary *values = [@{@"identity":account, @"master":master, @"salt":salt, @"hash":hash, @"failures":@0, @"after":@0} mutableCopy];
            if (profile) values[@"profile"] = profile;
            NSData *data = encode(values);
            if (existing) {
                NSDictionary *old = [NSPropertyListSerialization propertyListWithData:existing options:0 format:NULL error:NULL];
                requireOK([old[@"identity"] isEqual:account]);
                requireOK(SecItemUpdate((__bridge CFDictionaryRef)query,
                    (__bridge CFDictionaryRef)@{(__bridge id)kSecValueData:data}) == errSecSuccess);
            } else {
                NSMutableDictionary *add = query.mutableCopy;
                add[(__bridge id)kSecValueData] = data;
                requireOK(SecItemAdd((__bridge CFDictionaryRef)add, NULL) == errSecSuccess);
            }
            puts("Vaultwarden PIN configured.");
            return 0;
        }
        requireOK(code == errSecSuccess && existing != nil);
        NSMutableDictionary *record = [NSPropertyListSerialization propertyListWithData:existing
            options:NSPropertyListMutableContainers format:NULL error:NULL];
        requireOK(record && [record[@"hash"] length] == 32 && [record[@"salt"] length] == 16);
        double now = NSDate.date.timeIntervalSince1970;
        if ([record[@"after"] doubleValue] > now) return 3;
        profile = record[@"profile"];
        NSData *hash = derive(fields[@"pin"], record[@"salt"]);
        const uint8_t *a = hash.bytes, *b = [record[@"hash"] bytes];
        volatile uint8_t diff = 0;
        for (int i = 0; i < 32; i++) diff |= a[i] ^ b[i];
        int n = diff ? [record[@"failures"] intValue] + 1 : 0;
        record[@"failures"] = @(n >= 5 ? 0 : n);
        record[@"after"] = @(n >= 5 ? now + 900 : (diff ? now + 2 : 0));
        requireOK(SecItemUpdate((__bridge CFDictionaryRef)query,
            (__bridge CFDictionaryRef)@{(__bridge id)kSecValueData:encode(record)}) == errSecSuccess);
        if (diff) return n >= 5 ? 3 : 2;
        if ([action isEqual:@"change"]) {
            NSMutableData *salt = [NSMutableData dataWithLength:16];
            requireOK(SecRandomCopyBytes(kSecRandomDefault, salt.length, salt.mutableBytes) == errSecSuccess);
            requireOK([fields[@"next"] length] == 4);
            record[@"hash"] = derive(fields[@"next"], salt);
            record[@"salt"] = salt;
            requireOK(SecItemUpdate((__bridge CFDictionaryRef)query,
                (__bridge CFDictionaryRef)@{(__bridge id)kSecValueData:encode(record)}) == errSecSuccess);
            puts("ok");
            return 0;
        }
        if ([action isEqual:@"logout"]) {
            if (profile) {
                NSString *dir = profilePath(profile);
                NSFileManager *fm = NSFileManager.defaultManager;
                if ([fm fileExistsAtPath:dir]) requireOK([fm removeItemAtPath:dir error:NULL]);
            }
            requireOK(SecItemDelete((__bridge CFDictionaryRef)query) == errSecSuccess);
            puts("ok");
            return 0;
        }
        requireOK([record[@"identity"] isEqual:identity(nil)]);
        NSString *key = [[NSString alloc] initWithData:unlock(record[@"master"]) encoding:NSUTF8StringEncoding];
        NSDictionary *response = @{@"key":[key stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet],
                                    @"profile":profile ?: @""};
        [NSFileHandle.fileHandleWithStandardOutput writeData:[NSJSONSerialization dataWithJSONObject:response options:0 error:NULL]];
    }
    return 0;
}
