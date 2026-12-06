import resend from "../config/resend.js";
import otpGenerator from "otp-generator";
import ENV from "../services/simpleENV.js";

const { fromemail } = ENV;

const OTP_PURPOSES = {
  register: {
    subject: "Your registration OTP",
    heading: "Registration OTP",
    line: "Your registration OTP is:",
  },
  forgot: {
    subject: "Your password reset OTP",
    heading: "Password Reset OTP",
    line: "Your forgot password OTP is:",
  },
  login: {
    subject: "Your login OTP",
    heading: "Login OTP",
    line: "Your login OTP is:",
  },
};

export const sendOtpEmail = async (email, otp, purpose = "register") => {
  const p = OTP_PURPOSES[purpose] || OTP_PURPOSES.register;
  try {
    const { data, error } = await resend.emails.send({
      from: `Socialio <${fromemail}>`,
      to: email,
      subject: p.subject,
      html: `
        <h2>${p.heading}</h2>
        <p>${p.line}</p>
        <h1>${otp}</h1>
        <p>This OTP will expire in 5 minutes.</p>
        <p>If you didn't request this, you can ignore this email.</p>
      `,
    });

    if (error) {
      console.error(error);
      throw error;
    }

    console.log("Email Sent:", data);
  } catch (err) {
    console.log(err);
    throw err;
  }
};

export const generateOtp = () => {
  return otpGenerator.generate(6, {
    upperCaseAlphabets: false,
    lowerCaseAlphabets: false,
    specialChars: false,
  });
};