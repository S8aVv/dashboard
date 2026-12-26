$(document).ready(function () {
    $('.sampling-rate-input').on('change', function () {
        // Get the checkbox for the corresponding row
        var checkbox = $(this).parent().prev().prev().find('input[type="checkbox"]');

        // Check if selected value is not 0
        if ($(this).val() != '0') {
            checkbox.prop('checked', true);
        } else {
            checkbox.prop('checked', false);
        }
    });

    $('#setSensorConfigurationButton').on('click', async function () {
        // Check if the checkbox for the first set of sensors is checked
        if ($('#areSensorsEnabled').is(':checked')) {
            var sensorSamplingRate = $('#sensorSamplingRate').val();
            log("Setting sampling rate for IMU: " + sensorSamplingRate + " Hz")
            await openEarable.sensorManager.writeSensorConfig(0, sensorSamplingRate, 0);
        } else {
            // If the checkbox is not checked, set the sampling rate to 0
            log("Setting IMU disabled.")
            await openEarable.sensorManager.writeSensorConfig(0, 0, 0);
        }

        if ($('#isPressureSensorEnabled').is(':checked')) {
            var pressureSensorSamplingRate = $('#pressureSensorSamplingRate').val();
            log("Setting sampling rate for pressure sensor: " + pressureSensorSamplingRate + " Hz")
            await openEarable.sensorManager.writeSensorConfig(1, pressureSensorSamplingRate, 0);
        } else {
            log("Setting pressure sensor disabled.")
            await openEarable.sensorManager.writeSensorConfig(1, 0, 0);
        }

        // Check if the checkbox for the microphone is checked
        if ($('#isMicEnabled').is(':checked')) {
            var microphoneSamplingRate = $('#microphoneSamplingRate').val();
            log("Setting sampling rate for microphone: " + microphoneSamplingRate + " Hz");
            if (openEarable.firmwareVersion === "1.4.0") {
                // set gain negative to disable mic
                var gainInner = -1;
                var gainOuter = -1;
                // "Microphone" ticked but neither Inner nor Outer: that would tell the device
                // "both microphones off" and nothing would be recorded. Use the inner one.
                if (!$('#innerMicrophoneEnabled').is(':checked') && !$('#outerMicrophoneEnabled').is(':checked')) {
                    $('#innerMicrophoneEnabled').prop('checked', true);
                    log("未选择 Inner/Outer,自动使用 Inner 麦克风", "MESSAGE");
                }
                if ($('#innerMicrophoneEnabled').is(':checked')) {
                    gainInner = $('#microphoneGainInner').val()
                }
                if ($('#outerMicrophoneEnabled').is(':checked')) {
                    gainOuter = $('#microphoneGainOuter').val()
                }

                // Ensure gain values are in the range of int8 (-128 to 127)
                gainInner = (gainInner & 0xFF);
                gainOuter = (gainOuter & 0xFF);

                // Combine gainInner and gainOuter into a uint32
                var gainSetting = (gainInner & 0xFF) | ((gainOuter & 0xFF) << 8);

                await openEarable.sensorManager.writeSensorConfig(2, microphoneSamplingRate, gainSetting);
            } else if (openEarable.firmwareVersion === "1.3.0") {
                await openEarable.sensorManager.writeSensorConfig(2, microphoneSamplingRate, 0);
            }

        } else {
            // If the checkbox is not checked, set the sampling rate to 0
            log("Setting microphone disabled.")
            await openEarable.sensorManager.writeSensorConfig(2, 0, 0);
        }
    });

    $('#testOcclusionButton').on('click', async function () {
        recordMic = !recordMic; // Toggle recording state

        if (recordMic) {
            $("#testOcclusionButton").text("Stop");
            $("#testOcclusionButton").addClass("btn-stop");
            $("#testOcclusionButton").removeClass("btn-control");

            // Store original pressure sensor state
            var originalPressureEnabled = $('#isPressureSensorEnabled').is(':checked');
            var originalPressureRate = $('#pressureSensorSamplingRate').val();

            // Enable the isMicEnabled checkbox
            $('#isMicEnabled').prop('checked', true);

            // Keep the current microphoneSamplingRate value instead of forcing it to 16000
            var microphoneSamplingRate = $('#microphoneSamplingRate').val();
            log("Setting sampling rate for microphone: " + microphoneSamplingRate + " Hz");

            if (openEarable.firmwareVersion === "1.4.0") {
                // Set gain for inner mic, disable outer mic
                var gainInner = -1;
                var gainOuter = -1;

                // Enable the inner mic checkbox and disable the outer mic checkbox
                $('#innerMicrophoneEnabled').prop('checked', true);
                $('#outerMicrophoneEnabled').prop('checked', false);

                // Get gain for the inner mic
                gainInner = $('#microphoneGainInner').val();
                $('#microphoneGainOut').val(0);

                // Ensure gain values are in the range of int8 (-128 to 127)
                gainInner = (gainInner & 0xFF);

                // Combine gainInner and gainOuter into a uint32
                // Set byte to enable microphone streaming
                var gainSetting = (gainInner & 0xFF) | ((gainOuter & 0xFF) << 8) | ((1 & 0xFF) << 16);

                await openEarable.sensorManager.writeSensorConfig(2, microphoneSamplingRate, gainSetting);
            } else {
                // theoretically this code is never reached if connected to fw 1.4.0
                await openEarable.sensorManager.writeSensorConfig(2, microphoneSamplingRate, 0);
            }

            // disable IMU sensors
            $('#areSensorsEnabled').prop('checked', false); // IMU
            $('#sensorSamplingRate').val(0);
            await openEarable.sensorManager.writeSensorConfig(0, 0, 0); 

            // Handle pressure sensor based on original state
            if (originalPressureEnabled) {
                // Keep pressure sensor enabled if it was originally enabled
                log("Keeping pressure sensor enabled for occlusion test: " + originalPressureRate + " Hz");
                await openEarable.sensorManager.writeSensorConfig(1, originalPressureRate, 0);
            } else {
                // Disable pressure sensor if it wasn't originally enabled
                $('#isPressureSensorEnabled').prop('checked', false);
                $('#pressureSensorSamplingRate').val(0);
                await openEarable.sensorManager.writeSensorConfig(1, 0, 0);
            }
        } else {
            // When streaming stops, save what was received; nothing received, nothing to save
            if (rawData.length > 0) {
                createWavFileAndDownload(rawData);
            } else {
                log("没有收到蓝牙音频数据,不生成 recording.wav", "MESSAGE");
            }
            
            // Clear data after saving
            rawData = [];
            
            $("#testOcclusionButton").text("Test Occl.");
            $("#testOcclusionButton").removeClass("btn-stop");
            $("#testOcclusionButton").addClass("btn-control");

            $('#microphoneSamplingRate').val(0);
            $('#innerMicrophoneEnabled').prop('checked', false);
            $('#outerMicrophoneEnabled').prop('checked', false);
            $('#isMicEnabled').prop('checked', false);
            
            $('#isPressureSensorEnabled').prop('checked', false);
            $('#pressureSensorSamplingRate').val(0);

            // In this version, we just set the sampling rate and no gain settings are required
            await openEarable.sensorManager.writeSensorConfig(2, 0, 0);
        }
    });

    $('.btn-disable-sensors').on('click', async function () {
        // Set the sampling rate to 0 for all sensors
        await openEarable.sensorManager.writeSensorConfig(0, 0, 0);
        await openEarable.sensorManager.writeSensorConfig(1, 0, 0);
        await openEarable.sensorManager.writeSensorConfig(2, 0, 0);

        // Uncheck the checkboxes
        $('#areSensorsEnabled, #isMicEnabled, #isPressureSensorEnabled, #innerMicrophoneEnabled, #outerMicrophoneEnabled').prop('checked', false);

        // Reset the dropdowns to 0
        $('#sensorSamplingRate, #microphoneSamplingRate, #pressureSensorSamplingRate').val('0');
        $('#microphoneGainInner').val('40');
        $('#microphoneGainOuter').val('40');
    });

    $('#isMicEnabled').on('change', function () {
        if (!$(this).is(':checked')) {
            $('#innerMicrophoneEnabled').prop('checked', false);
            $('#outerMicrophoneEnabled').prop('checked', false);
        } else if (!$('#innerMicrophoneEnabled').is(':checked') && !$('#outerMicrophoneEnabled').is(':checked')) {
            // a microphone must be chosen for anything to be recorded
            $('#innerMicrophoneEnabled').prop('checked', true);
        }
    });

    $('#innerMicrophoneEnabled').on('change', function () {
        if ($(this).is(':checked')) {
            $('#isMicEnabled').prop('checked', true);
        } else if (!$('#outerMicrophoneEnabled').is(':checked')) {
            $('#isMicEnabled').prop('checked', false);
        }
    });

    $('#outerMicrophoneEnabled').on('change', function () {
        if ($(this).is(':checked')) {
            $('#isMicEnabled').prop('checked', true);
        } else if (!$('#innerMicrophoneEnabled').is(':checked')) {
            $('#isMicEnabled').prop('checked', false);
        }
    });

    $('#microphoneSamplingRate').on('change', function () {
        if ($(this).val() == 0) {
            $('#isMicEnabled').prop('checked', false);
            $('#innerMicrophoneEnabled').prop('checked', false);
            $('#outerMicrophoneEnabled').prop('checked', false);
        } else if (!$('#innerMicrophoneEnabled').is(':checked') && !$('#outerMicrophoneEnabled').is(':checked')) {
            // choosing a rate ticks "Microphone"; a microphone must be chosen as well
            $('#innerMicrophoneEnabled').prop('checked', true);
        }
    });
});
