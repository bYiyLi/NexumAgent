use strict;
use warnings;
use Cwd qw(abs_path);
use Digest::SHA;
use Fcntl qw(O_RDONLY O_NOFOLLOW O_NONBLOCK O_DIRECTORY O_WRONLY O_CREAT O_EXCL S_ISDIR S_ISREG);
use File::Temp qw(tempfile);

my ($action, $profile, $stage, $name, $size, $digest) = @ARGV;
my $uid = $>;
my $temp = $ENV{TMPDIR} || '/tmp';
exit 1 unless $temp =~ m{^/};
$temp = abs_path($temp) // exit 1;
umask 0077;

sub open_directory {
    my ($path) = @_;
    sysopen(my $dir, $path, O_RDONLY | O_NOFOLLOW | O_DIRECTORY) or exit 1;
    return $dir;
}

my $temp_dir = open_directory($temp);
my @temp_info = stat($temp_dir);
exit 1 unless @temp_info && ($temp_info[4] == $uid || $temp_info[4] == 0)
    && (!($temp_info[2] & 0022) || ($temp_info[2] & 01000));
chdir($temp_dir) or exit 1;
for my $component ("nexum-artifacts-$uid", $profile) {
    mkdir($component, 0700) if $action eq 'publish' && !lstat($component);
    my $dir = open_directory($component);
    my @info = stat($dir);
    exit 1 unless @info && S_ISDIR($info[2]) && ($info[2] & 07777) == 0700 && $info[4] == $uid;
    chdir($dir) or exit 1;
}

sub safe_file {
    my (@info) = @_;
    return @info && S_ISREG($info[2]) && !($info[2] & 0077) && $info[3] == 1 && $info[4] == $uid;
}

my $source = $action eq 'restore' ? $name : $stage;
sysopen(my $input, $source, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or exit 1;
my @input_info = stat($input);
exit 1 unless safe_file(@input_info) && $input_info[7] == $size;

my ($output, $partial);
END { unlink($partial) if defined($partial); }
if ($action eq 'restore') {
    sysopen($output, $stage, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600) or exit 1;
} else {
    ($output, $partial) = tempfile('.download-XXXXXXXX', DIR => '.', UNLINK => 0);
}

my $sha = Digest::SHA->new(256);
my $remaining = $size;
while ($remaining > 0) {
    my $read = read($input, my $buffer, $remaining < 65536 ? $remaining : 65536);
    exit 1 unless $read;
    print {$output} $buffer or exit 1;
    $sha->add($buffer);
    $remaining -= $read;
}
my $extra = read($input, my $last, 1);
exit 1 unless defined($extra) && $extra == 0 && lc($digest) eq $sha->hexdigest;
close($output) or exit 1;
if ($action eq 'publish') {
    my @existing = lstat($name);
    exit 1 if @existing && !safe_file(@existing);
    rename($partial, $name) or exit 1;
    undef $partial;
}
print "nexum_artifact_cached\n";
